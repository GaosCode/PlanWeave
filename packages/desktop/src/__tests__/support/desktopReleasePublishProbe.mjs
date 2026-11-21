import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const [command, ...args] = process.argv.slice(2);
const {
  RELEASE_PROBE_GIT: git,
  RELEASE_PROBE_REMOTE: remote,
  RELEASE_PROBE_LOG: log,
  RELEASE_PROBE_STATE: state,
  RELEASE_PROBE_FAULT: fault,
  RELEASE_PROBE_OTHER: otherSha,
  VERSION: version,
  GITHUB_SHA: candidateSha
} = process.env;
const tag = `v${version}`;
const ref = `refs/tags/${tag}`;

function record(action) {
  appendFileSync(log, `${JSON.stringify({ action, args })}\n`);
}

function moveTag(sha) {
  execFileSync(git, ["--git-dir", remote, "update-ref", ref, sha]);
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function callGit() {
  if (args[0] === "ls-remote" || args[0] === "fetch") {
    record(args[0] === "ls-remote" ? "read-tag-ref" : "fetch-tag");
  }
  const result = spawnSync(git, args, { encoding: "utf8" });
  if (result.error) throw result.error;
  if (fault === "move-after-advertisement" && args[0] === "ls-remote" && result.status === 0) {
    moveTag(otherSha);
  }
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status ?? 1;
}

function listReleases() {
  record("list-releases");
  if (!args.includes("--paginate") || !args.includes("--slurp")) {
    return fail("Release reads must include all pages");
  }
  switch (fault) {
    case "permission-denied":
      return fail("gh: Resource not accessible by integration (HTTP 403)");
    case "not-found":
      return fail("gh: Not Found (HTTP 404)");
    case "release-network":
      return fail("dial tcp: i/o timeout");
    case "malformed-list":
      return console.log(JSON.stringify([[{ tag_name: tag }]]));
    default:
      return process.stdout.write(readFileSync(state));
  }
}

function readReleases() {
  return JSON.parse(readFileSync(state));
}

function findRelease(pages = readReleases()) {
  return pages.flat().find((release) => release.tag_name === tag);
}

function addRelease(draft) {
  const pages = readReleases();
  pages[pages.length - 1].push({
    id: 42,
    tag_name: tag,
    draft,
    assets: [],
    publicationCount: Number(!draft)
  });
  writeFileSync(state, JSON.stringify(pages));
}

function uploadAssets(paths, releaseId) {
  const pages = readReleases();
  const release = findRelease(pages);
  if (!release || (releaseId !== undefined && release.id !== releaseId)) {
    return fail("Release not found");
  }
  for (const path of paths) {
    const name = basename(path);
    if (
      fault === "first-upload-502-with-starter" &&
      !release.assets.some((asset) => asset.name === name)
    ) {
      release.assets.push({ id: 99, name, state: "starter", size: 0, digest: null });
      writeFileSync(state, JSON.stringify(pages));
      return fail("HTTP 502: Bad Gateway");
    }
    if (
      fault === "first-upload-503" ||
      (fault === "partial-upload-503" && release.assets.length > 0)
    ) {
      return fail("HTTP 503: Service Unavailable");
    }
    if (fault === "missing-after-upload" && name === "fixture.zip") return;
    const content = readFileSync(path);
    const existing = release.assets.findIndex((asset) => asset.name === name);
    if (existing >= 0) {
      if (!args.includes("--clobber")) return fail("Asset already exists");
      release.assets.splice(existing, 1);
    }
    release.assets.push({
      id: release.nextAssetId ?? 100,
      name,
      state: "uploaded",
      size: content.length,
      digest:
        fault === "omit-digest-after-upload" && name === "fixture.zip"
          ? null
          : `sha256:${createHash("sha256").update(content).digest("hex")}`
    });
    release.nextAssetId = release.assets[release.assets.length - 1].id + 1;
    writeFileSync(state, JSON.stringify(pages));
    if (fault === "move-after-upload" && name === "fixture.zip") moveTag(otherSha);
    if (fault === "publish-after-first-asset" && release.assets.length === 1) {
      publishRelease(pages, release);
    }
  }
}

function publishRelease(pages, release) {
  release.draft = false;
  release.publicationCount += 1;
  writeFileSync(state, JSON.stringify(pages));
}

function releaseApi() {
  const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
  const endpoint = args.find((arg) => arg.startsWith("https://") || arg.startsWith("repos/"));
  const upload =
    /^https:\/\/uploads\.github\.com\/repos\/fixture\/repo\/releases\/(\d+)\/assets\?name=([^&]+)$/.exec(
      endpoint
    );
  if (method === "POST" && upload) {
    record("upload-release");
    const path = args[args.indexOf("--input") + 1];
    if (
      decodeURIComponent(upload[2]) !== basename(path) ||
      !args.includes("Content-Type: application/octet-stream")
    ) {
      return fail("Invalid upload inputs");
    }
    return uploadAssets([path], Number(upload[1]));
  }

  const pages = readReleases();
  const release = findRelease(pages);
  const read = /^repos\/\{owner\}\/\{repo\}\/releases\/(\d+)\/assets\?per_page=100$/.exec(endpoint);
  if (read) {
    record("list-assets");
    if (!args.includes("--paginate") || !args.includes("--slurp")) {
      return fail("Asset reads must include all pages");
    }
    if (!release || release.id !== Number(read[1])) return fail("Release not found");
    if (fault === "publish-during-asset-list" && release.draft) {
      publishRelease(pages, release);
    }
    if (fault === "replace-after-upload" && release.assets.length === 2) {
      release.id += 1;
      writeFileSync(state, JSON.stringify(pages));
    }
    const assets = release.assets.map(({ id, name, state, size, digest }) => ({
      id,
      name,
      state,
      size,
      digest
    }));
    console.log(JSON.stringify([assets.slice(0, 1), assets.slice(1)]));
    return;
  }

  const releaseReference = /^repos\/\{owner\}\/\{repo\}\/releases\/(\d+)$/.exec(endpoint);
  if (method === "GET" && releaseReference) {
    record("read-release");
    if (!release || release.id !== Number(releaseReference[1])) return fail("Release not found");
    console.log(
      JSON.stringify({ id: release.id, tag_name: release.tag_name, draft: release.draft })
    );
    return;
  }
  if (method === "PATCH" && releaseReference && args.includes("draft=false")) {
    record("publish-release");
    if (!release || release.id !== Number(releaseReference[1])) return fail("Release not found");
    if (fault === "publish-unconfirmed") return console.log(JSON.stringify(release));
    publishRelease(pages, release);
    console.log(JSON.stringify(release));
    return;
  }

  const remove = /^repos\/\{owner\}\/\{repo\}\/releases\/assets\/(\d+)$/.exec(endpoint);
  if (method === "DELETE" && remove) {
    record("delete-asset");
    const asset = release?.assets.find(({ id }) => id === Number(remove[1]));
    if (!asset) return fail("Asset not found");
    release.assets = release.assets.filter(({ id }) => id !== asset.id);
    writeFileSync(state, JSON.stringify(pages));
    return;
  }

  record("unexpected-gh-command");
  fail(`Unexpected gh API command: ${args.join(" ")}`);
}

function callGh() {
  if (
    args[0] === "api" &&
    !args.includes("POST") &&
    args.includes("repos/{owner}/{repo}/releases?per_page=100")
  ) {
    return listReleases();
  }
  if (
    args[0] === "api" &&
    args.includes("POST") &&
    args.includes("repos/{owner}/{repo}/git/refs")
  ) {
    record("create-tag");
    if (!args.includes(`ref=${ref}`) || !args.includes(`sha=${candidateSha}`)) {
      return fail("Unexpected ref creation inputs");
    }
    moveTag(fault === "tag-conflict-other" ? otherSha : candidateSha);
    if (fault === "tag-create-denied") {
      return fail("gh: Resource not accessible by integration (HTTP 403)");
    }
    if (fault === "tag-conflict-other" || fault === "tag-conflict-same") {
      return fail("gh: Reference already exists (HTTP 422)");
    }
    return;
  }
  if (args[0] === "api") return releaseApi();
  if (args[0] === "release" && args[2] === tag) {
    record(`${args[1]}-release`);
    switch (args[1]) {
      case "create":
        if (!args.includes("--verify-tag") || args[args.indexOf("--target") + 1] !== candidateSha) {
          return fail("Release creation must require an existing tag and use the candidate SHA");
        }
        addRelease(args.includes("--draft") || fault === "release-conflict");
        if (fault === "release-create-denied") {
          return fail("HTTP 403: Forbidden");
        }
        if (fault === "move-after-create") moveTag(otherSha);
        if (fault === "release-conflict") {
          return fail(
            "HTTP 422: Validation Failed (https://api.github.com/repos/fixture/repo/releases)\nRelease.tag_name already exists"
          );
        }
        return;
      case "upload":
        return uploadAssets(args.slice(3).filter((arg) => arg !== "--clobber"));
      case "view":
        if (!findRelease()) return fail("release not found");
        console.log(JSON.stringify({ tagName: tag }));
        return;
    }
  }
  record("unexpected-gh-command");
  fail(`Unexpected gh command: ${args.join(" ")}`);
}

if (command === "git") callGit();
else if (command === "gh") callGh();
else throw new Error(`Unexpected probe command ${command}`);
