import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

const commitIdPattern = /^[0-9a-f]{40}$/;
const assetNamePattern = /^[0-9A-Za-z][0-9A-Za-z._+-]*[0-9A-Za-z]$/;
const releasesPath = "repos/{owner}/{repo}/releases";
const tagConflict = /^gh: Reference already exists \(HTTP (?:409|422)\)$/;
const releaseConflict =
  /^HTTP 422: Validation Failed \([^\n]+\)\nRelease\.tag_name already exists$/;

function run(label, command, args, { missingExitCode, conflict, timeout = 120_000 } = {}) {
  const { status, stdout, stderr, error, signal } = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout
  });
  if (status === 0) {
    return stdout.trimEnd();
  }
  if (!error && !signal) {
    if (status === missingExitCode && !stdout && !stderr) {
      return null;
    }
    if (conflict?.test((stderr + stdout).trim())) {
      return null;
    }
  }
  const reason = error?.message || signal || `exit ${status}`;
  const detail = [stderr?.trim(), stdout?.trim()].filter(Boolean).join("\n");
  throw new Error(`${label} failed (${reason}). ${detail}`.trimEnd());
}

function github(label, args, options) {
  return run(label, "gh", ["api", ...args], options);
}

function listGitHubPages(label, path) {
  const pages = JSON.parse(github(label, ["--paginate", "--slurp", `${path}?per_page=100`]));
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    throw new Error(`GitHub returned an invalid ${label}.`);
  }
  return pages.flat();
}

function isPositiveId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function isRelease(release) {
  return (
    isPositiveId(release?.id) &&
    typeof release.tag_name === "string" &&
    release.tag_name.length > 0 &&
    typeof release.draft === "boolean"
  );
}

function findRelease(tag) {
  const releases = listGitHubPages("release listing", releasesPath);
  if (releases.some((release) => !isRelease(release))) {
    throw new Error("GitHub returned invalid release metadata.");
  }

  const matches = releases.filter((release) => release.tag_name === tag);
  if (matches.length > 1) {
    throw new Error(`GitHub returned multiple releases for ${tag}.`);
  }
  return matches[0] ?? null;
}

function remoteTagCommit(ref) {
  const advertised = run(
    "Remote tag lookup",
    "git",
    ["ls-remote", "--refs", "--exit-code", "origin", ref],
    { missingExitCode: 2 }
  );
  if (advertised === null) {
    return null;
  }

  const [objectId, advertisedRef, extra] = advertised.split("\t");
  if (!commitIdPattern.test(objectId) || advertisedRef !== ref || extra !== undefined) {
    throw new Error(`Git returned invalid remote tag metadata for ${ref}.`);
  }

  run("Remote tag fetch", "git", [
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    "--depth=1",
    "origin",
    ref
  ]);
  const fetchedId = run("Fetched tag lookup", "git", ["rev-parse", "--verify", "FETCH_HEAD"]);
  if (fetchedId !== objectId) {
    throw new Error(`Remote ${ref} changed during verification.`);
  }

  return run("Remote tag commit resolution", "git", [
    "--no-replace-objects",
    "rev-parse",
    "--verify",
    "FETCH_HEAD^{commit}"
  ]);
}

function preflight({ tag, ref, expectedSha }) {
  const release = findRelease(tag);
  const actualSha = remoteTagCommit(ref);
  if (actualSha === null && release) {
    throw new Error(`GitHub Release ${tag} exists without its remote Git tag.`);
  }
  if (actualSha !== null && actualSha !== expectedSha) {
    throw new Error(`Remote ${tag} resolves to ${actualSha}; expected ${expectedSha}.`);
  }
  return { release, hasTag: actualSha !== null };
}

function releaseCandidate({ VERSION: version, GITHUB_SHA: expectedSha, GH_REPO: repository }) {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (!version || version !== packageJson.version) {
    throw new Error("VERSION must match the checked-out Desktop package version.");
  }
  const head = run("Checked-out commit lookup", "git", ["rev-parse", "--verify", "HEAD"]);
  if (!commitIdPattern.test(expectedSha) || head !== expectedSha) {
    throw new Error("GITHUB_SHA must match the full checked-out commit ID.");
  }
  if (!/^[0-9A-Za-z-]+\/[0-9A-Za-z._-]+$/.test(repository) || /\/\.{1,2}$/.test(repository)) {
    throw new Error("GH_REPO must identify the current GitHub repository.");
  }

  const tag = `v${version}`;
  const ref = `refs/tags/${tag}`;
  run("Release tag name validation", "git", ["check-ref-format", ref]);
  return { version, expectedSha, repository, tag, ref };
}

function prepareRelease(candidate) {
  const { version, tag, ref, expectedSha } = candidate;
  let { release, hasTag } = preflight(candidate);
  if (!hasTag) {
    github(
      "Create release tag",
      [
        "--method",
        "POST",
        "repos/{owner}/{repo}/git/refs",
        "--silent",
        "--raw-field",
        `ref=${ref}`,
        "--raw-field",
        `sha=${expectedSha}`
      ],
      { conflict: tagConflict }
    );
    ({ release, hasTag } = preflight(candidate));
    if (!hasTag) throw new Error(`Could not verify the new release tag ${tag}.`);
  }

  if (!release) {
    run(
      "Create draft release",
      "gh",
      [
        "release",
        "create",
        tag,
        "--draft",
        "--verify-tag",
        "--target",
        expectedSha,
        "--title",
        version,
        "--generate-notes"
      ],
      { conflict: releaseConflict }
    );
    ({ release } = preflight(candidate));
    if (!release) throw new Error(`Could not verify the new release ${tag}.`);
  }
  return release;
}

async function localReleaseAssets(directory) {
  if (!(await lstat(directory)).isDirectory()) {
    throw new Error(`Expected an artifact directory at ${directory}.`);
  }
  const names = (await readdir(directory)).sort();
  if (names.length === 0) {
    throw new Error("No verified Desktop release artifacts were downloaded.");
  }

  const assets = new Map();
  for (const name of names) {
    if (!assetNamePattern.test(name) || name.includes("..")) {
      throw new Error(`Invalid release asset filename: ${JSON.stringify(name)}.`);
    }
    const path = join(directory, name);
    const file = await lstat(path);
    if (!file.isFile() || file.size === 0) {
      throw new Error(`Release asset ${name} must be a non-empty regular file.`);
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) {
      hash.update(chunk);
    }
    assets.set(name, { name, path, size: file.size, digest: `sha256:${hash.digest("hex")}` });
  }
  return assets;
}

function artifactDigest(assets) {
  const metadata = [...assets.values()].map(({ name, size, digest }) => [name, size, digest]);
  return createHash("sha256").update(JSON.stringify(metadata)).digest("hex");
}

function checkReleaseAssets(release, expected) {
  const assets = listGitHubPages("release asset listing", `${releasesPath}/${release.id}/assets`);
  const missing = new Map(expected);
  const starters = [];
  const names = new Set();
  const ids = new Set();

  for (const asset of assets) {
    if (
      !isPositiveId(asset?.id) ||
      typeof asset.name !== "string" ||
      !asset.name ||
      names.has(asset.name) ||
      ids.has(asset.id)
    ) {
      throw new Error("GitHub returned invalid or duplicate release asset metadata.");
    }
    names.add(asset.name);
    ids.add(asset.id);

    const local = expected.get(asset.name);
    if (!local) {
      if (release.draft) throw new Error(`Unexpected draft asset ${JSON.stringify(asset.name)}.`);
      continue;
    }

    if (release.draft && asset.state === "starter" && asset.size === 0 && asset.digest == null) {
      starters.push(asset.id);
      continue;
    }
    if (asset.state !== "uploaded" || asset.size !== local.size || asset.digest !== local.digest) {
      throw new Error(
        `Release asset ${local.name} does not match the verified local file's state, size and SHA-256.`
      );
    }
    missing.delete(local.name);
  }

  return { missing, starters };
}

function requireCompleteAssets(release, expected) {
  const { missing } = checkReleaseAssets(release, expected);
  if (missing.size > 0) {
    const status = release.draft ? "Draft" : "Published";
    throw new Error(
      `${status} release ${release.tag_name} is missing assets: ${[...missing.keys()].join(", ")}.`
    );
  }
}

function requireSameDraft(release, current, operation) {
  if (
    !isRelease(current) ||
    current.id !== release.id ||
    current.tag_name !== release.tag_name ||
    !current.draft
  ) {
    throw new Error(`Draft release ${release.tag_name} changed before ${operation}.`);
  }
}

function writeDraftAsset(release, label, args, options) {
  const current = JSON.parse(
    github("Read draft before asset write", [`${releasesPath}/${release.id}`])
  );
  requireSameDraft(release, current, "writing assets");
  github(label, args, options);
}

function uploadMissingAssets(candidate, release, expected) {
  const { missing, starters } = checkReleaseAssets(release, expected);
  for (const id of starters) {
    writeDraftAsset(release, "Remove empty upload placeholder", [
      "--method",
      "DELETE",
      `${releasesPath}/assets/${id}`,
      "--silent"
    ]);
  }

  const endpoint = `https://uploads.github.com/repos/${candidate.repository}/releases/${release.id}/assets`;
  for (const asset of missing.values()) {
    writeDraftAsset(
      release,
      `Upload release asset ${asset.name}`,
      [
        "--method",
        "POST",
        `${endpoint}?name=${encodeURIComponent(asset.name)}`,
        "--input",
        asset.path,
        "--header",
        "Content-Type: application/octet-stream",
        "--silent"
      ],
      { timeout: 0 }
    );
  }
}

function publishRelease(expected) {
  const candidate = releaseCandidate(process.env);
  const release = prepareRelease(candidate);

  if (!release.draft) {
    requireCompleteAssets(release, expected);
    console.log(
      `Release ${candidate.tag} (${release.id}) is already published with verified assets.`
    );
    return;
  }

  uploadMissingAssets(candidate, release, expected);
  requireCompleteAssets(release, expected);
  const current = preflight(candidate).release;
  requireSameDraft(release, current, "publication");

  const published = JSON.parse(
    github("Publish verified draft", [
      "--method",
      "PATCH",
      `${releasesPath}/${release.id}`,
      "--field",
      "draft=false"
    ])
  );
  if (
    !isRelease(published) ||
    published.id !== release.id ||
    published.tag_name !== candidate.tag ||
    published.draft
  ) {
    throw new Error(`GitHub did not confirm publication of ${candidate.tag} (${release.id}).`);
  }
  console.log(`Published ${candidate.tag} (${release.id}) with ${expected.size} verified assets.`);
}

try {
  const assets = await localReleaseAssets("desktop-artifacts");
  const digest = artifactDigest(assets);
  if (process.argv.length === 3 && process.argv[2] === "--asset-digest") {
    console.log(`digest=${digest}`);
  } else if (process.argv.length === 2) {
    if (digest !== process.env.VERIFIED_ASSET_DIGEST) {
      throw new Error(
        "Downloaded Desktop release artifacts do not match the verified asset digest."
      );
    }
    publishRelease(assets);
  } else {
    throw new Error("Expected no arguments or --asset-digest.");
  }
} catch (error) {
  console.error(`Desktop release: ${error.message}`);
  process.exitCode = 1;
}
