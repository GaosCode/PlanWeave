import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const commitIdPattern = /^[0-9a-f]{40}$/;

function runRead(label, command, args, missingExitCode) {
  const { status, stdout, stderr, error, signal } = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000
  });
  if (status === 0) {
    return stdout.trimEnd();
  }
  if (status === missingExitCode && !stdout && !stderr) {
    return null;
  }
  const reason = error?.message || signal || `exit ${status}`;
  throw new Error(`${label} failed (${reason}). ${stderr?.trim() ?? ""}`.trimEnd());
}

function releaseExists(tag) {
  const response = runRead("GitHub Release listing", "gh", [
    "api",
    "--paginate",
    "--slurp",
    "repos/{owner}/{repo}/releases?per_page=100"
  ]);
  const pages = JSON.parse(response);
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    throw new Error("GitHub returned an invalid release listing.");
  }

  const releases = pages.flat();
  if (
    releases.some(
      (release) =>
        typeof release?.tag_name !== "string" ||
        !release.tag_name ||
        !Number.isSafeInteger(release.id) ||
        release.id <= 0
    )
  ) {
    throw new Error("GitHub returned invalid release metadata.");
  }
  const matches = releases.filter((release) => release.tag_name === tag);
  if (matches.length > 1) {
    throw new Error(`GitHub returned multiple releases for ${tag}.`);
  }
  return matches.length === 1;
}

function remoteTagCommit(ref) {
  const advertised = runRead(
    "Remote tag lookup",
    "git",
    ["ls-remote", "--refs", "--exit-code", "origin", ref],
    2
  );
  if (advertised === null) {
    return null;
  }

  const [objectId, advertisedRef, extra] = advertised.split("\t");
  if (!commitIdPattern.test(objectId) || advertisedRef !== ref || extra !== undefined) {
    throw new Error(`Git returned invalid remote tag metadata for ${ref}.`);
  }

  runRead("Remote tag fetch", "git", [
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    "--depth=1",
    "origin",
    ref
  ]);
  const fetchedId = runRead("Fetched tag lookup", "git", ["rev-parse", "--verify", "FETCH_HEAD"]);
  if (fetchedId !== objectId) {
    throw new Error(`Remote ${ref} changed during verification.`);
  }

  return runRead("Remote tag commit resolution", "git", [
    "--no-replace-objects",
    "rev-parse",
    "--verify",
    "FETCH_HEAD^{commit}"
  ]);
}

function preflight({ VERSION: version, GITHUB_SHA: expectedSha }) {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (!version || version !== packageJson.version) {
    throw new Error("VERSION must match the checked-out Desktop package version.");
  }
  const head = runRead("Checked-out commit lookup", "git", ["rev-parse", "--verify", "HEAD"]);
  if (!commitIdPattern.test(expectedSha) || head !== expectedSha) {
    throw new Error("GITHUB_SHA must match the full checked-out commit ID.");
  }

  const tag = `v${version}`;
  const ref = `refs/tags/${tag}`;
  runRead("Release tag name validation", "git", ["check-ref-format", ref]);
  const hasRelease = releaseExists(tag);
  const actualSha = remoteTagCommit(ref);
  if (actualSha === null) {
    if (hasRelease) {
      throw new Error(`GitHub Release ${tag} exists without its remote Git tag.`);
    }
    return "create-tag";
  }
  if (actualSha !== expectedSha) {
    throw new Error(`Remote ${tag} resolves to ${actualSha}; expected ${expectedSha}.`);
  }
  return hasRelease ? "upload" : "create-release";
}

try {
  console.log(preflight(process.env));
} catch (error) {
  console.error(`Desktop release preflight: ${error.message}`);
  process.exitCode = 1;
}
