#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { load } from "js-yaml";

const packageJsonPath = fileURLToPath(new URL("../package.json", import.meta.url));

const releaseMatrix = [
  {
    platform: "linux",
    target: "AppImage",
    os: "linux",
    arch: "x86_64",
    ext: "AppImage",
    artifact: "default",
    update: "required"
  },
  {
    platform: "linux",
    target: "deb",
    os: "linux",
    arch: "amd64",
    ext: "deb",
    artifact: "default",
    update: "optional"
  },
  {
    platform: "linux",
    target: "tar.gz",
    os: "linux",
    arch: "x64",
    ext: "tar.gz",
    artifact: "default"
  },
  {
    platform: "mac",
    target: "dmg",
    os: "mac",
    arch: "universal",
    ext: "dmg",
    artifact: "dmg",
    update: "optional"
  },
  {
    platform: "mac",
    target: "zip",
    os: "mac",
    arch: "universal",
    ext: "zip",
    artifact: "default",
    update: "required"
  },
  {
    platform: "win",
    target: "nsis",
    os: "win",
    arch: "x64",
    ext: "exe",
    artifact: "default",
    update: "required"
  },
  { platform: "win", target: "zip", os: "win", arch: "x64", ext: "zip", artifact: "default" }
];

const updateMetadataAssets = {
  linux: "latest-linux.yml",
  mac: "latest-mac.yml",
  win: "latest.yml"
};

function assertRecord(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${name} to be an object.`);
  }
  return value;
}

function readString(record, key, name) {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected ${name}.${key} to be a non-empty string.`);
  }
  return value;
}

function readStringArray(record, key, name) {
  const value = record[key];
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || entry.length === 0)
  ) {
    throw new Error(`Expected ${name}.${key} to be an array of target names.`);
  }
  return value;
}

function assertTarget(targets, platform, target) {
  if (!targets[platform].includes(target)) {
    throw new Error(`Desktop electron-builder config is missing ${platform} target ${target}.`);
  }
}

export async function loadDesktopBuildConfig(path = packageJsonPath) {
  const packageJson = assertRecord(
    JSON.parse(await readFile(path, "utf8")),
    "packages/desktop/package.json"
  );
  const build = assertRecord(packageJson.build, "packages/desktop/package.json build");
  const dmg = assertRecord(build.dmg, "packages/desktop/package.json build.dmg");
  const linux = assertRecord(build.linux, "packages/desktop/package.json build.linux");
  const mac = assertRecord(build.mac, "packages/desktop/package.json build.mac");
  const win = assertRecord(build.win, "packages/desktop/package.json build.win");

  const config = {
    version: readString(packageJson, "version", "packages/desktop/package.json"),
    productName: readString(build, "productName", "build"),
    artifactName: readString(build, "artifactName", "build"),
    dmgArtifactName: readString(dmg, "artifactName", "build.dmg"),
    targets: {
      linux: readStringArray(linux, "target", "build.linux"),
      mac: readStringArray(mac, "target", "build.mac"),
      win: readStringArray(win, "target", "build.win")
    }
  };

  for (const entry of releaseMatrix) {
    assertTarget(config.targets, entry.platform, entry.target);
  }

  return config;
}

function renderArtifactName(template, variables) {
  return template.replace(/\$\{([^}]+)\}/g, (match, key) => {
    if (!Object.hasOwn(variables, key)) {
      throw new Error(`Unsupported artifactName variable ${match}.`);
    }
    return variables[key];
  });
}

function releasePackages(config, version) {
  return releaseMatrix.map((entry) => {
    const template = entry.artifact === "dmg" ? config.dmgArtifactName : config.artifactName;
    const name = renderArtifactName(template, {
      productName: config.productName,
      version,
      os: entry.os,
      arch: entry.arch,
      ext: entry.ext
    });
    return { name, platform: entry.platform, update: entry.update };
  });
}

function releaseAssetNames(packages) {
  return [...packages.map(({ name }) => name), ...Object.values(updateMetadataAssets)];
}

export function expectedReleaseAssets(config, version) {
  return releaseAssetNames(releasePackages(config, version));
}

function formatList(names) {
  return names.length === 0 ? "  (none)" : names.map((name) => `  - ${name}`).join("\n");
}

async function requireReleaseFile(directory, name, context) {
  const file = await lstat(resolve(directory, name)).catch((error) => {
    throw new Error(`${context}: Could not inspect ${name}: ${error.message}`, { cause: error });
  });
  if (!file.isFile() || file.size === 0) {
    throw new Error(`${context}: ${name} must be a non-empty regular file.`);
  }
  return file.size;
}

function readUpdateFileName(record, key, field) {
  const reference = readString(record, key, field);
  let name;
  try {
    name = decodeURIComponent(reference);
  } catch (error) {
    throw new Error(`${field}.${key} has invalid URL encoding: ${reference}.`, { cause: error });
  }
  if (/[\\/:]/u.test(name) || /[?#]/u.test(reference) || name === "." || name === "..") {
    throw new Error(`${field}.${key} must reference a local asset basename: ${reference}.`);
  }
  return name;
}

function readSha512(record, field) {
  const digest = readString(record, "sha512", field);
  const bytes = Buffer.from(digest, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== digest) {
    throw new Error(`${field}.sha512 must be a base64-encoded SHA-512 digest.`);
  }
  return digest;
}

async function hashReleaseFile(directory, name) {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(resolve(directory, name))) {
    hash.update(chunk);
  }
  return hash.digest("base64");
}

function verifyLegacyUpdateInfo(metadata, files) {
  if (!Object.hasOwn(metadata, "path") && !Object.hasOwn(metadata, "sha512")) {
    return;
  }
  const name = readUpdateFileName(metadata, "path", "legacy update metadata");
  const digest = readSha512(metadata, `legacy update metadata for ${name}`);
  if (files.get(name) !== digest) {
    throw new Error(`Legacy path/sha512 for ${name} must match a files entry.`);
  }
}

async function verifyUpdateMetadata(directory, version, manifestName, packages, sizes, digests) {
  const context = `Desktop release ${version}, ${manifestName}`;
  await requireReleaseFile(directory, manifestName, context);
  try {
    const metadata = assertRecord(
      load(await readFile(resolve(directory, manifestName), "utf8")),
      "update metadata"
    );
    if (metadata.version !== version) {
      throw new Error(`Expected version ${version}; found ${JSON.stringify(metadata.version)}.`);
    }
    if (manifestName === updateMetadataAssets.win && Object.hasOwn(metadata, "packages")) {
      const webPackages = assertRecord(metadata.packages, "packages");
      const references = Object.values(webPackages).flatMap((entry) =>
        typeof entry?.path === "string" && entry.path.length > 0 ? [JSON.stringify(entry.path)] : []
      );
      const detail = references.length > 0 ? `: ${references.join(", ")}` : "";
      throw new Error(`Web installer packages are unsupported${detail}.`);
    }
    if (!Array.isArray(metadata.files)) {
      throw new Error("Expected a files array.");
    }

    const allowed = new Set(packages.filter(({ update }) => update).map(({ name }) => name));
    const files = new Map();
    for (const [index, value] of metadata.files.entries()) {
      const field = `files[${index}]`;
      const file = assertRecord(value, field);
      const name = readUpdateFileName(file, "url", field);
      if (!allowed.has(name)) {
        throw new Error(`${name} is not an allowed update asset for this platform and version.`);
      }
      if (files.has(name)) {
        throw new Error(`Duplicate update asset reference: ${name}.`);
      }
      if (!Number.isSafeInteger(file.size) || file.size <= 0) {
        throw new Error(`${name} must declare a positive integer size in bytes.`);
      }
      const actualSize = sizes.get(name);
      if (actualSize !== file.size) {
        throw new Error(`Size mismatch for ${name}: expected ${file.size}, found ${actualSize}.`);
      }
      const digest = readSha512(file, name);
      if (!digests.has(name)) {
        digests.set(name, await hashReleaseFile(directory, name));
      }
      if (digests.get(name) !== digest) {
        throw new Error(`SHA-512 mismatch for ${name}.`);
      }
      files.set(name, digest);
    }

    for (const { name, update } of packages) {
      if (update === "required" && !files.has(name)) {
        throw new Error(`Missing update entry for ${name}.`);
      }
    }
    verifyLegacyUpdateInfo(metadata, files);
  } catch (error) {
    throw new Error(`${context}: ${error.message}`, { cause: error });
  }
}

export async function verifyAssets(directory, config, logger = console) {
  const { version } = config;
  const packages = releasePackages(config, version);
  const entries = await readdir(directory, { withFileTypes: true });
  const actual = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const expected = releaseAssetNames(packages).sort();
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = expected.filter((name) => !actualSet.has(name));
  const extra = actual.filter((name) => !expectedSet.has(name));

  logger.log(`Actual release assets:\n${formatList(actual)}`);
  logger.log(`Expected release assets:\n${formatList(expected)}`);
  if (extra.length > 0) {
    logger.log(`Extra release assets:\n${formatList(extra)}`);
  }

  if (missing.length > 0) {
    const manifestsByPackage = new Map(
      packages.map(({ name, platform }) => [name, updateMetadataAssets[platform]])
    );
    const missingWithManifest = missing.map((name) =>
      manifestsByPackage.has(name) ? `${manifestsByPackage.get(name)}: ${name}` : name
    );
    throw new Error(
      `Missing required release assets for ${version}:\n${formatList(missingWithManifest)}`
    );
  }

  const sizes = new Map();
  for (const { name, platform } of packages) {
    const context = `Desktop release ${version}, ${updateMetadataAssets[platform]}`;
    sizes.set(name, await requireReleaseFile(directory, name, context));
  }
  const digests = new Map();
  for (const [platform, manifestName] of Object.entries(updateMetadataAssets)) {
    await verifyUpdateMetadata(
      directory,
      version,
      manifestName,
      packages.filter((entry) => entry.platform === platform),
      sizes,
      digests
    );
  }

  return { actual, expected, missing, extra };
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir" || arg === "--version") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${arg}.`);
      }
      options[arg.slice(2)] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--dir=")) {
      options.dir = arg.slice("--dir=".length);
      continue;
    }
    if (arg.startsWith("--version=")) {
      options.version = arg.slice("--version=".length);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (!options.dir) {
    throw new Error("Missing required argument --dir.");
  }
  if (!options.version) {
    throw new Error("Missing required argument --version.");
  }
  return options;
}

export async function runCli(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const config = await loadDesktopBuildConfig();
  if (options.version !== config.version) {
    throw new Error(
      `Version mismatch: --version ${options.version} does not match packages/desktop/package.json version ${config.version}.`
    );
  }

  await verifyAssets(resolve(process.cwd(), options.dir), config);
  console.log("Release asset verification passed.");
}

const isDirectRun =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  try {
    await runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
