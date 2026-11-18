import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const scriptPath = resolve(repoRoot, "packages/desktop/scripts/verify-release-assets.mjs");
const { dump } = createRequire(import.meta.url)("js-yaml") as {
  dump(value: unknown): string;
};
const desktopPackage = JSON.parse(
  await readFile(resolve(repoRoot, "packages/desktop/package.json"), "utf8")
) as { version: string; scripts?: Record<string, string> };
const { version } = desktopPackage;
const assets = {
  appImage: `PlanWeave-${version}-linux-x86_64.AppImage`,
  deb: `PlanWeave-${version}-linux-amd64.deb`,
  linuxArchive: `PlanWeave-${version}-linux-x64.tar.gz`,
  dmg: `PlanWeave-${version}-universal.dmg`,
  macZip: `PlanWeave-${version}-mac-universal.zip`,
  installer: `PlanWeave-${version}-win-x64.exe`,
  winZip: `PlanWeave-${version}-win-x64.zip`
};

type BuildConfig = {
  version: string;
  productName: string;
  artifactName: string;
  dmgArtifactName: string;
  targets: {
    linux: string[];
    mac: string[];
    win: string[];
  };
};

type ReleaseAssetsModule = {
  loadDesktopBuildConfig(): Promise<BuildConfig>;
  expectedReleaseAssets(config: BuildConfig, version: string): string[];
};

function assetContents(name: string) {
  return Buffer.concat([Buffer.from([0, 255, 128]), Buffer.from(name)]);
}

function sha512(contents: Buffer) {
  return createHash("sha512").update(contents).digest("base64");
}

type UpdateFile = { url: string; size: number | string; sha512: string };

function updateManifest(primary: string, ...additional: string[]) {
  const files = [primary, ...additional].map((url): UpdateFile => {
    const contents = assetContents(url);
    return { url, size: contents.length, sha512: sha512(contents) };
  });
  return { version, files, path: primary, sha512: files[0].sha512 };
}

const manifests = {
  "latest-linux.yml": () => updateManifest(assets.appImage, assets.deb),
  "latest-mac.yml": () => updateManifest(assets.macZip, assets.dmg),
  "latest.yml": () => updateManifest(assets.installer)
};

async function writeReleaseFixture(directory: string) {
  await Promise.all([
    ...Object.values(assets).map((name) =>
      writeFile(resolve(directory, name), assetContents(name))
    ),
    ...Object.entries(manifests).map(([name, makeManifest]) =>
      writeFile(resolve(directory, name), dump(makeManifest()))
    )
  ]);
}

function runVerifier(...args: string[]) {
  return execFileAsync(process.execPath, [scriptPath, ...args], { cwd: repoRoot });
}

type ManifestFailure = {
  name: string;
  manifest: keyof typeof manifests;
  change(metadata: ReturnType<typeof updateManifest>): void;
  diagnostic: string;
};

const invalidManifests: ManifestFailure[] = [
  {
    name: "an earlier manifest version",
    manifest: "latest-mac.yml",
    change: (metadata) => {
      metadata.version = "0.0.0";
    },
    diagnostic: `Expected version ${version}; found "0.0.0".`
  },
  {
    name: "a reference to a package from another platform",
    manifest: "latest-linux.yml",
    change: (metadata) => {
      metadata.files[0].url = assets.installer;
    },
    diagnostic: `${assets.installer} is not an allowed update asset for this platform and version.`
  },
  {
    name: "a byte count given as a string",
    manifest: "latest.yml",
    change: (metadata) => {
      metadata.files[0].size = String(metadata.files[0].size);
    },
    diagnostic: `${assets.installer} must declare a positive integer size in bytes.`
  },
  {
    name: "a size mismatch in an additional update entry",
    manifest: "latest-mac.yml",
    change: (metadata) => {
      metadata.files[1].size = assetContents(assets.dmg).length + 1;
    },
    diagnostic: `Size mismatch for ${assets.dmg}`
  },
  {
    name: "a missing required update entry even though its package exists",
    manifest: "latest-linux.yml",
    change: (metadata) => {
      metadata.files.shift();
    },
    diagnostic: `Missing update entry for ${assets.appImage}.`
  },
  {
    name: "a valid legacy digest that disagrees with the files entry",
    manifest: "latest.yml",
    change: (metadata) => {
      metadata.sha512 = sha512(assetContents(assets.winZip));
    },
    diagnostic: `Legacy path/sha512 for ${assets.installer} must match a files entry.`
  }
];

describe("release asset verification", () => {
  it("derives expected release assets from the desktop build config and release matrix", async () => {
    const releaseAssets = (await import(pathToFileURL(scriptPath).href)) as ReleaseAssetsModule;
    const config = await releaseAssets.loadDesktopBuildConfig();

    expect(releaseAssets.expectedReleaseAssets(config, config.version)).toEqual([
      ...Object.values(assets),
      ...Object.keys(manifests)
    ]);
  });

  it("rejects a CLI version that does not match packages/desktop/package.json", async () => {
    await expect(runVerifier("--dir", tmpdir(), "--version", "0.0.0")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Version mismatch")
    });
  });

  it("keeps the desktop release workflow wired to the manifest-driven verifier", async () => {
    const workflowSource = await readFile(
      resolve(repoRoot, ".github/workflows/desktop-release.yml"),
      "utf8"
    );
    const verifyAssetsStart = workflowSource.indexOf("  verify-assets:");
    const verifyAssetsEnd = workflowSource.indexOf("\n  publish:", verifyAssetsStart);
    const verifyAssetsJob = workflowSource.slice(verifyAssetsStart, verifyAssetsEnd);

    expect(desktopPackage.scripts?.["verify:release-assets"]).toBe(
      "node scripts/verify-release-assets.mjs"
    );
    expect(verifyAssetsJob).toContain("uses: actions/checkout@v4");
    expect(verifyAssetsJob).toContain(
      'node packages/desktop/scripts/verify-release-assets.mjs --dir desktop-artifacts --version "${VERSION}"'
    );
    expect(verifyAssetsJob).not.toContain("required_patterns=");
    expect(verifyAssetsJob).not.toContain("PlanWeave-${VERSION}-linux-x86_64.AppImage");
  });
});

describe("release asset verifier CLI with three platform manifests", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(resolve(tmpdir(), "planweave-release-assets-"));
    await writeReleaseFixture(directory);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("accepts manifests with matching package bytes and legacy fields", async () => {
    const { stdout } = await runVerifier("--dir", directory, "--version", version);

    expect(stdout).toContain("Release asset verification passed.");
  });

  it("allows and reports an additional blockmap", async () => {
    const extraAsset = `${assets.installer}.blockmap`;
    await writeFile(resolve(directory, extraAsset), assetContents(extraAsset));

    const { stdout } = await runVerifier(`--dir=${directory}`, `--version=${version}`);

    expect(stdout).toContain(`Extra release assets:\n  - ${extraAsset}`);
    expect(stdout).toContain("Release asset verification passed.");
  });

  it.each(invalidManifests)("rejects $name", async ({ manifest, change, diagnostic }) => {
    const metadata = manifests[manifest]();
    change(metadata);
    await writeFile(resolve(directory, manifest), dump(metadata));

    await expect(runVerifier("--dir", directory, "--version", version)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`Desktop release ${version}, ${manifest}: ${diagnostic}`)
    });
  });

  it("rejects a web installer package reference in the Windows manifest", async () => {
    const path = `PlanWeave-${version}-win-x64.7z`;
    const contents = assetContents(path);
    await appendFile(
      resolve(directory, "latest.yml"),
      dump({ packages: { x64: { path, size: contents.length, sha512: sha512(contents) } } })
    );

    await expect(runVerifier("--dir", directory, "--version", version)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        `Desktop release ${version}, latest.yml: Web installer packages are unsupported: "${path}".`
      )
    });
  });

  it("reports the manifest and filename when a referenced package is missing", async () => {
    await unlink(resolve(directory, assets.deb));

    await expect(runVerifier("--dir", directory, "--version", version)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`latest-linux.yml: ${assets.deb}`)
    });
  });

  it("rejects an empty installer", async () => {
    await writeFile(resolve(directory, assets.installer), Buffer.alloc(0));

    await expect(runVerifier("--dir", directory, "--version", version)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        `latest.yml: ${assets.installer} must be a non-empty regular file.`
      )
    });
  });

  it("rejects a one-byte change with the original installer length", async () => {
    const contents = assetContents(assets.installer);
    contents[0] ^= 1;
    await writeFile(resolve(directory, assets.installer), contents);

    await expect(runVerifier("--dir", directory, "--version", version)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`latest.yml: SHA-512 mismatch for ${assets.installer}.`)
    });
  });
});
