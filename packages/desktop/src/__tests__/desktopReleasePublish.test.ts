import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

type WorkflowStep = {
  id?: string;
  run?: string;
  env?: Record<string, string>;
  uses?: string;
  with?: { ref?: string };
};
type WorkflowJob = {
  if?: string;
  outputs?: Record<string, string>;
  needs?: string | string[];
  permissions?: { contents: string };
  concurrency?: { group: string; "cancel-in-progress": boolean };
  steps: WorkflowStep[];
};
type Workflow = {
  on: { workflow_dispatch: { inputs: { publish: { default: string } } } };
  permissions: { contents: string };
  jobs: Record<string, WorkflowJob>;
};

const exec = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../../..");
const desktopRoot = join(repoRoot, "packages/desktop");
const desktopRequire = createRequire(join(desktopRoot, "package.json"));
const builderRequire = createRequire(desktopRequire.resolve("electron-builder/package.json"));
const builderLibRequire = createRequire(builderRequire.resolve("app-builder-lib/package.json"));
const { load } = builderLibRequire("js-yaml") as { load: (source: string) => Workflow };
const workflow = load(
  await readFile(join(repoRoot, ".github/workflows/desktop-release.yml"), "utf8")
);
const version = "1.2.3";
const tag = `v${version}`;
const tagRef = `refs/tags/${tag}`;
const fixtureAssets = { "fixture.exe": "first test asset", "fixture.zip": "second test asset" };

type ProbeAsset = {
  id: number;
  name: string;
  state: string;
  size: number;
  digest: string | null;
  storedBytes?: string;
};
type ProbeRelease = {
  id: number;
  tag_name: string;
  draft: boolean;
  publicationCount: number;
  assets: ProbeAsset[];
};

it("gates publish writes on verified artifacts and serializes matching versions without cancelling uploads", () => {
  const { build, publish, "verify-assets": verify } = workflow.jobs;
  const groupFor = (repository: string, releaseVersion: string) =>
    publish.concurrency?.group
      .replace(/\$\{\{\s*github\.repository\s*\}\}/g, repository)
      .replace(/\$\{\{\s*inputs\.version\s*\}\}/g, releaseVersion);

  const currentGroup = groupFor("fixture/repo", "1.2.3");
  expect(currentGroup).toBe("desktop-release-fixture/repo-v1.2.3");
  expect(groupFor("fixture/repo", "1.2.4")).not.toBe(currentGroup);
  expect(publish.concurrency?.["cancel-in-progress"]).toBe(false);
  expect(workflow.on.workflow_dispatch.inputs.publish.default).toBe("false");
  expect(workflow.permissions.contents).toBe("read");
  expect(build.if).toBeUndefined();
  expect(verify.if).toBeUndefined();
  expect(build.permissions?.contents ?? workflow.permissions.contents).toBe("read");
  expect(verify.permissions?.contents ?? workflow.permissions.contents).toBe("read");
  expect(publish.if).toBe("inputs.publish == 'true'");
  expect(publish.permissions?.contents).toBe("write");
  expect([publish.needs].flat()).toContain("verify-assets");
  expect(publish.steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with?.ref).toBe(
    "${{ github.sha }}"
  );
  const digestStep = verify.steps.find((step) => step.id === "asset-digest");
  expect(digestStep?.run).toBeTruthy();
  expect(verify.outputs?.["assets-digest"]).toBe("${{ steps.asset-digest.outputs.digest }}");
  expect(publish.steps.find((step) => step.run)?.env).toMatchObject({
    VERSION: "${{ inputs.version }}",
    GH_REPO: "${{ github.repository }}",
    GH_TOKEN: "${{ github.token }}",
    VERIFIED_ASSET_DIGEST: "${{ needs.verify-assets.outputs.assets-digest }}"
  });
});

type TagTarget = "candidate" | "annotated" | "nested" | "other" | "tree";
type PublishCase = {
  name: string;
  target?: TagTarget;
  hasRelease?: boolean;
  fault?: string;
  transportError?: boolean;
  finalTarget?: TagTarget;
  writes: string[];
  order: string[];
  error?: string;
};

const lookup = ["list-releases", "read-tag-ref"];
const readTag = [...lookup, "fetch-tag"];
const completeDraft = ["upload-release", "upload-release", "publish-release"];
const upload = [
  "list-assets",
  "upload-release",
  "upload-release",
  "list-assets",
  ...readTag,
  "publish-release"
];
const cases: PublishCase[] = [
  {
    name: "creates and verifies a missing tag before creating and publishing the draft",
    finalTarget: "candidate",
    writes: ["create-tag", "create-release", ...completeDraft],
    order: [...lookup, "create-tag", ...readTag, "create-release", ...readTag, ...upload]
  },
  ...(["candidate", "annotated", "nested"] as const).map((target) => ({
    name: `publishes an existing draft with a matching ${target} tag target`,
    target,
    hasRelease: true,
    writes: completeDraft,
    order: [...readTag, ...upload]
  })),
  {
    name: "creates only the Release when its matching tag already exists",
    target: "candidate",
    writes: ["create-release", ...completeDraft],
    order: [...readTag, "create-release", ...readTag, ...upload]
  },
  ...[true, false].map((hasRelease) => ({
    name: `refuses a different commit with Release existence ${hasRelease}`,
    target: "other" as const,
    hasRelease,
    writes: [],
    order: readTag,
    error: "resolves to"
  })),
  {
    name: "refuses a Release that has lost its tag",
    hasRelease: true,
    writes: [],
    order: lookup,
    error: "exists without its remote Git tag"
  },
  {
    name: "refuses a ref that resolves to a tree",
    target: "tree",
    writes: [],
    order: readTag,
    error: "Remote tag commit resolution failed"
  },
  ...[
    ["permission-denied", "HTTP 403"],
    ["not-found", "HTTP 404"],
    ["release-network", "i/o timeout"],
    ["malformed-list", "invalid release metadata"]
  ].map(([fault, error]) => ({
    name: `refuses an unsuccessful Release read (${fault})`,
    fault,
    writes: [],
    order: ["list-releases"],
    error
  })),
  {
    name: "refuses a failed Git remote lookup",
    transportError: true,
    writes: [],
    order: lookup,
    error: "Remote tag lookup failed"
  },
  {
    name: "refuses an advertised tag that moves before fetch",
    target: "candidate",
    fault: "move-after-advertisement",
    finalTarget: "other",
    writes: [],
    order: readTag,
    error: "changed during verification"
  },
  {
    name: "continues after a first tag creation conflict only when the winning tag matches",
    fault: "tag-conflict-same",
    finalTarget: "candidate",
    writes: ["create-tag", "create-release", ...completeDraft],
    order: [...lookup, "create-tag", ...readTag, "create-release", ...readTag, ...upload]
  },
  {
    name: "refuses to create a Release if a concurrent tag creator used a different SHA",
    fault: "tag-conflict-other",
    finalTarget: "other",
    writes: ["create-tag"],
    order: [...lookup, "create-tag", ...readTag],
    error: "resolves to"
  },
  {
    name: "does not treat denied tag creation as success even if a matching tag appears",
    fault: "tag-create-denied",
    finalTarget: "candidate",
    writes: ["create-tag"],
    order: [...lookup, "create-tag"],
    error: "HTTP 403"
  },
  {
    name: "rechecks after a concurrent Release creator wins before uploading",
    target: "candidate",
    fault: "release-conflict",
    writes: ["create-release", ...completeDraft],
    order: [...readTag, "create-release", ...readTag, ...upload]
  },
  {
    name: "does not upload after denied creation even if a Release appears",
    target: "candidate",
    fault: "release-create-denied",
    writes: ["create-release"],
    order: [...readTag, "create-release"],
    error: "HTTP 403"
  },
  {
    name: "does not upload when the post-create read finds the tag has moved",
    target: "candidate",
    finalTarget: "other",
    fault: "move-after-create",
    writes: ["create-release"],
    order: [...readTag, "create-release", ...readTag],
    error: "resolves to"
  }
];

describe.skipIf(process.platform === "win32")(
  "desktop publish workflow with a bare Git origin",
  () => {
    let directory: string;
    let checkout: string;
    let remote: string;
    let env: NodeJS.ProcessEnv;
    let realGit: string;
    let targets: Record<TagTarget, string>;

    async function git(...args: string[]) {
      return (await exec(realGit, args, { cwd: checkout, env, timeout: 10_000 })).stdout.trim();
    }

    beforeAll(async () => {
      directory = await mkdtemp(join(tmpdir(), "planweave-desktop-publish-"));
      checkout = join(directory, "checkout");
      remote = join(directory, "origin.git");
      const bin = join(directory, "bin");
      const scripts = join(checkout, "packages/desktop/scripts");
      const assets = join(checkout, "desktop-artifacts");
      const probe = join(testDir, "support/desktopReleasePublishProbe.mjs");
      realGit = (await exec("bash", ["-c", "command -v git"])).stdout.trim();
      env = {
        PATH: [bin, dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
        HOME: directory,
        TMPDIR: directory,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "file",
        GIT_AUTHOR_NAME: "Release fixture",
        GIT_COMMITTER_NAME: "Release fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        GH_REPO: "fixture/repo",
        GH_TOKEN: "fixture",
        VERSION: version,
        RELEASE_PROBE_SCRIPT: probe,
        RELEASE_PROBE_GIT: realGit,
        RELEASE_PROBE_REMOTE: remote,
        RELEASE_PROBE_LOG: join(directory, "actions.jsonl"),
        RELEASE_PROBE_STATE: join(directory, "releases.json")
      };

      await Promise.all([bin, scripts, assets].map((path) => mkdir(path, { recursive: true })));
      await Promise.all([
        copyFile(
          join(desktopRoot, "scripts/preflight-release-publish.mjs"),
          join(scripts, "preflight-release-publish.mjs")
        ),
        writeFile(join(checkout, "packages/desktop/package.json"), JSON.stringify({ version })),
        ...Object.entries(fixtureAssets).map(([name, contents]) =>
          writeFile(join(assets, name), contents)
        ),
        ...["git", "gh"].map((command) =>
          writeFile(
            join(bin, command),
            `#!/bin/sh\nexec node "$RELEASE_PROBE_SCRIPT" ${command} "$@"\n`,
            { mode: 0o755 }
          )
        )
      ]);
      const digestCommand = workflow.jobs["verify-assets"].steps.find(
        (step) => step.id === "asset-digest"
      )?.run;
      if (!digestCommand) throw new Error("Expected a verification job asset digest step");
      const outputs = join(directory, "verified-outputs");
      await exec("bash", ["--noprofile", "--norc", "-e", "-c", digestCommand], {
        cwd: checkout,
        env: { ...env, GITHUB_OUTPUT: outputs }
      });
      const digestOutput = (await readFile(outputs, "utf8")).trim();
      expect(digestOutput).toMatch(/^digest=[0-9a-f]{64}$/);
      env.VERIFIED_ASSET_DIGEST = digestOutput.slice("digest=".length);

      await git("init", "-q", "--initial-branch=main");
      await git("add", "packages");
      await git("commit", "-qm", "Desktop release candidate");
      const candidate = await git("rev-parse", "HEAD");
      const tree = await git("rev-parse", "HEAD^{tree}");
      const other = await git("commit-tree", tree, "-p", candidate, "-m", "Other commit");
      await git("tag", "-a", "-m", "Inner annotation", "inner", candidate);
      await git("tag", "-a", "-m", "Outer annotation", "outer", "inner");
      const annotated = await git("rev-parse", "inner");
      const nested = await git("rev-parse", "outer");
      targets = { candidate, annotated, nested, other, tree };
      env.GITHUB_SHA = candidate;
      env.RELEASE_PROBE_OTHER = other;
      await git("init", "-q", "--bare", remote);
      await git("--git-dir", remote, "fetch", "-q", checkout, candidate, other, annotated, nested);
      await git("remote", "add", "origin", remote);
    }, 30_000);

    afterAll(async () => {
      if (directory) await rm(directory, { recursive: true, force: true });
    });

    async function runPublish(fault?: string, verifiedDigest = env.VERIFIED_ASSET_DIGEST) {
      const scripts = workflow.jobs.publish.steps.flatMap((step) => (step.run ? [step.run] : []));
      expect(scripts.length).toBeGreaterThan(0);
      return exec(
        "bash",
        ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", scripts.join("\n")],
        {
          cwd: checkout,
          env: { ...env, VERIFIED_ASSET_DIGEST: verifiedDigest, RELEASE_PROBE_FAULT: fault },
          timeout: 15_000
        }
      ).then(
        ({ stderr }) => ({ code: 0, stderr }),
        (error: { code: number; stderr: string }) => error
      );
    }

    async function resetReleases(release?: ProbeRelease) {
      await writeFile(join(directory, "actions.jsonl"), "");
      await writeFile(
        join(directory, "releases.json"),
        JSON.stringify([[{ id: 41, tag_name: "v1.2.2", draft: false }], release ? [release] : []])
      );
    }

    async function currentRelease() {
      const pages = JSON.parse(
        await readFile(join(directory, "releases.json"), "utf8")
      ) as ProbeRelease[][];
      const matches = pages.flat().filter((release) => release.tag_name === tag);
      expect(matches).toHaveLength(1);
      return matches[0];
    }

    async function readCalls() {
      return (await readFile(join(directory, "actions.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { action: string; args: string[] });
    }

    function writeActions(calls: Awaited<ReturnType<typeof readCalls>>) {
      return calls
        .map(({ action }) => action)
        .filter((action) => /^(create|upload|publish|delete)-/.test(action));
    }

    async function setupExistingTag(release?: ProbeRelease) {
      await git("remote", "set-url", "origin", remote);
      await git("--git-dir", remote, "update-ref", tagRef, targets.candidate);
      await resetReleases(release);
    }

    it.each([
      { fault: "first-upload-503", uploadedBeforeFailure: 0, status: 503, starter: false },
      { fault: "partial-upload-503", uploadedBeforeFailure: 1, status: 503, starter: false },
      {
        fault: "first-upload-502-with-starter",
        uploadedBeforeFailure: 0,
        status: 502,
        starter: true
      }
    ])("keeps the same private Release through $fault and publishes once after retry", async ({
      fault,
      uploadedBeforeFailure,
      status,
      starter
    }) => {
      await setupExistingTag();

      const first = await runPublish(fault);
      expect(first.code).toBe(1);
      expect(first.stderr).toContain(`HTTP ${status}`);
      const draft = await currentRelease();
      expect(draft.draft, JSON.stringify(draft)).toBe(true);
      expect(draft.publicationCount).toBe(0);
      const completed = draft.assets.filter(({ state }) => state === "uploaded");
      expect(completed).toHaveLength(uploadedBeforeFailure);
      expect(draft.assets).toHaveLength(uploadedBeforeFailure + Number(starter));
      const failureCalls = (await readCalls()).length;

      const retry = await runPublish();
      expect(retry.code, retry.stderr).toBe(0);
      const published = await currentRelease();
      expect(published.id).toBe(draft.id);
      expect(published.draft).toBe(false);
      expect(published.publicationCount).toBe(1);
      expect(published.assets.map(({ name }) => name).sort()).toEqual(Object.keys(fixtureAssets));
      for (const asset of completed) {
        expect(published.assets.find(({ name }) => name === asset.name)).toEqual(asset);
      }
      const writes = writeActions((await readCalls()).slice(failureCalls));
      expect(writes).toEqual([
        ...(starter ? ["delete-asset"] : []),
        ...Array(Object.keys(fixtureAssets).length - uploadedBeforeFailure).fill("upload-release"),
        "publish-release"
      ]);

      const retryCalls = (await readCalls()).length;
      const publicRerun = await runPublish();
      expect(publicRerun.code, publicRerun.stderr).toBe(0);
      expect(writeActions((await readCalls()).slice(retryCalls))).toEqual([]);
      expect(await currentRelease()).toEqual(published);
    }, 30_000);

    it.each([
      { fault: "missing-after-upload", error: "is missing assets: fixture.zip" },
      { fault: "omit-digest-after-upload", error: "fixture.zip does not match" },
      { fault: "move-after-upload", error: "resolves to" },
      { fault: "replace-after-upload", error: "changed before publication" }
    ])("keeps the draft private when $fault", async ({ fault, error }) => {
      await setupExistingTag();

      const result = await runPublish(fault);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(error);
      expect(await currentRelease()).toMatchObject({ draft: true, publicationCount: 0 });
      expect(writeActions(await readCalls())).not.toContain("publish-release");
    });

    it.each([
      "missing digest",
      "missing verified artifact"
    ])("refuses to write with a %s", async (fault) => {
      await setupExistingTag();
      const assetPath = join(checkout, "desktop-artifacts/fixture.zip");
      const temporarilyMissingPath = join(directory, "fixture.zip");
      if (fault === "missing verified artifact") {
        await rename(assetPath, temporarilyMissingPath);
      }

      try {
        const result = await runPublish(undefined, fault === "missing digest" ? "" : undefined);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("do not match the verified asset digest");
        expect(writeActions(await readCalls())).toEqual([]);
      } finally {
        if (fault === "missing verified artifact") {
          await rename(temporarilyMissingPath, assetPath);
        }
      }
    });

    it("requires GitHub to confirm that the same Release is public", async () => {
      await setupExistingTag();

      const result = await runPublish("publish-unconfirmed");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("GitHub did not confirm publication");
      expect(await currentRelease()).toMatchObject({ draft: true, publicationCount: 0 });
    });

    it("fails without writes for an incomplete pre-existing public Release", async () => {
      const release = { id: 42, tag_name: tag, draft: false, publicationCount: 1, assets: [] };
      await setupExistingTag(release);

      const result = await runPublish();
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Published release");
      expect(result.stderr).toContain("is missing assets");
      expect(writeActions(await readCalls())).toEqual([]);
      expect(await currentRelease()).toEqual(release);
    });

    it.each([
      { name: "a wrong digest", remoteDigest: true, draft: true },
      { name: "a missing digest", remoteDigest: false, draft: true },
      { name: "a missing digest on a complete public Release", remoteDigest: false, draft: false }
    ])("rejects same-size asset bytes with $name without writes", async ({
      remoteDigest,
      draft
    }) => {
      const [badAsset, matchingAsset] = Object.entries(fixtureAssets).map(
        ([name, content], index) => {
          const bytes = Buffer.from(content);
          if (index === 0) bytes[0] ^= 1;
          return {
            id: 77 + index,
            name,
            state: "uploaded",
            size: bytes.length,
            digest:
              index === 0 && !remoteDigest
                ? null
                : `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
            storedBytes: bytes.toString("hex")
          };
        }
      );
      expect(badAsset.size).toBe(Buffer.byteLength(fixtureAssets["fixture.exe"]));
      expect(badAsset.storedBytes).not.toBe(
        Buffer.from(fixtureAssets["fixture.exe"]).toString("hex")
      );
      const release = {
        id: 42,
        tag_name: tag,
        draft,
        publicationCount: Number(!draft),
        assets: draft ? [badAsset] : [badAsset, matchingAsset]
      };
      await setupExistingTag(release);

      const result = await runPublish();
      expect({
        code: result.code,
        release: await currentRelease(),
        writes: writeActions(await readCalls())
      }).toEqual({ code: 1, release, writes: [] });
      expect(result.stderr).toContain("fixture.exe does not match the verified local file");
    });

    it.each([
      { phase: "the asset list", fault: "publish-during-asset-list", starter: false, writes: [] },
      { phase: "the starter list", fault: "publish-during-asset-list", starter: true, writes: [] },
      {
        phase: "the first upload",
        fault: "publish-after-first-asset",
        starter: false,
        writes: ["upload-release"]
      }
    ])("stops asset writes when the same Release turns public during $phase", async ({
      fault,
      starter,
      writes
    }) => {
      const assets = starter
        ? [{ id: 99, name: "fixture.exe", state: "starter", size: 0, digest: null }]
        : [];
      await setupExistingTag({ id: 42, tag_name: tag, draft: true, publicationCount: 0, assets });

      const result = await runPublish(fault);
      expect({
        code: result.code,
        release: await currentRelease(),
        writes: writeActions(await readCalls())
      }).toMatchObject({ code: 1, release: { id: 42, draft: false, publicationCount: 1 }, writes });
      if (starter) expect((await currentRelease()).assets).toEqual(assets);
      expect(result.stderr).toContain("changed before writing assets");
    });

    it.each(cases)("$name", async (scenario) => {
      await git(
        "remote",
        "set-url",
        "origin",
        scenario.transportError ? join(directory, "missing.git") : remote
      );
      if (scenario.target) {
        await git("--git-dir", remote, "update-ref", tagRef, targets[scenario.target]);
      } else {
        await git("--git-dir", remote, "update-ref", "-d", tagRef);
      }
      await resetReleases(
        scenario.hasRelease
          ? { id: 42, tag_name: tag, draft: true, publicationCount: 0, assets: [] }
          : undefined
      );

      const result = await runPublish(scenario.fault);
      const calls = await readCalls();
      const actions = calls.map(({ action }) => action);
      const diagnostic = JSON.stringify({ result, calls, targets });

      expect(actions, diagnostic).not.toContain("unexpected-gh-command");
      expect(writeActions(calls), diagnostic).toEqual(scenario.writes);
      let position = -1;
      for (const action of scenario.order) {
        position = actions.indexOf(action, position + 1);
        expect(position, diagnostic).toBeGreaterThanOrEqual(0);
      }
      expect(result.code, diagnostic).toBe(scenario.error ? 1 : 0);
      if (scenario.error) expect(result.stderr, diagnostic).toContain(scenario.error);

      const finalTarget = scenario.finalTarget ?? scenario.target;
      if (finalTarget) {
        expect(await git("--git-dir", remote, "rev-parse", tagRef)).toBe(targets[finalTarget]);
        if (finalTarget !== "tree") {
          expect(await git("--git-dir", remote, "rev-parse", `${tagRef}^{commit}`)).toBe(
            finalTarget === "other" ? targets.other : targets.candidate
          );
        }
      } else {
        expect(await git("--git-dir", remote, "for-each-ref", tagRef)).toBe("");
      }
    });
  }
);
