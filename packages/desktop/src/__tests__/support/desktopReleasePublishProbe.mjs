import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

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

function hasRelease() {
  return JSON.parse(readFileSync(state))
    .flat()
    .some((release) => release.tag_name === tag);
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
  if (args[0] === "release" && args[2] === tag) {
    record(`${args[1]}-release`);
    switch (args[1]) {
      case "create":
        if (!args.includes("--verify-tag") || args[args.indexOf("--target") + 1] !== candidateSha) {
          return fail("Release creation must require an existing tag and use the candidate SHA");
        }
        writeFileSync(state, JSON.stringify([[{ id: 1, tag_name: tag }]]));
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
        if (!args.includes("desktop-artifacts/fixture.zip") || !args.includes("--clobber")) {
          return fail("Upload must include the fixture asset and allow replacing an asset");
        }
        if (!hasRelease()) return fail("release not found");
        return;
      case "view":
        if (!hasRelease()) return fail("release not found");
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
