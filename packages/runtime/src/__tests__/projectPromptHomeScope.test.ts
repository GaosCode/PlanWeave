import { getDesktopProjectSnapshot } from "../desktop/graph/projectSnapshotModel.js";
import { projectInstanceIdentity } from "../projectInstance.js";
import * as fs from "node:fs/promises";
import { renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as roots from "../fs/projectRootIdentity.js";
import {
  readDesktopActiveTaskCanvasId,
  readDesktopProjectPrompt,
  readDesktopProjectPromptPolicy,
  initManagedProject,
  initOrOpenProject,
  listProjects,
  updateDesktopProjectPrompt,
  updateDesktopProjectPromptPolicy
} from "../desktop/projectApi.js";
import * as locks from "../fs/withProjectMutationLock.js";
import { resolveProjectWorkspace } from "../project.js";
import {
  readProjectPrompt,
  readProjectPromptBytes,
  readProjectPromptPolicy,
  updateProjectPrompt,
  updateProjectPromptPolicy
} from "../projectPromptPolicy.js";
import { updateGlobalPrompt } from "../globalPrompt.js";
import type { PackageWorkspaceRef } from "../types.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    writeFile: vi.fn(actual.writeFile),
    realpath: vi.fn(actual.realpath),
    rename: vi.fn(actual.rename),
    mkdir: vi.fn(actual.mkdir)
  };
});
let actual: typeof fs;
let root: string;
const originalHome = process.env.PLANWEAVE_HOME;
beforeEach(async () => {
  actual = await vi.importActual<typeof fs>("node:fs/promises");
  vi.mocked(fs.readFile).mockReset().mockImplementation(actual.readFile);
  vi.mocked(fs.writeFile).mockReset().mockImplementation(actual.writeFile);
  vi.mocked(fs.realpath).mockReset().mockImplementation(actual.realpath);
  vi.mocked(fs.rename).mockReset().mockImplementation(actual.rename);
  vi.mocked(fs.mkdir).mockReset().mockImplementation(actual.mkdir);
  root = await fs.mkdtemp(join(tmpdir(), "planweave-prompt-home-"));
});
afterEach(async () => {
  if (originalHome === undefined) delete process.env.PLANWEAVE_HOME;
  else process.env.PLANWEAVE_HOME = originalHome;
  await actual.rm(root, { recursive: true, force: true });
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture() {
  const source = join(root, "source");
  const homeA = join(root, "home-a"),
    homeB = join(root, "home-b");
  await fs.mkdir(source);
  process.env.PLANWEAVE_HOME = homeA;
  const a = await resolveProjectWorkspace(source);
  process.env.PLANWEAVE_HOME = homeB;
  const b = await resolveProjectWorkspace(source);
  const policyA = join(a.workspaceRoot, "policy", "prompt-policy.json");
  const policyB = join(b.workspaceRoot, "policy", "prompt-policy.json");
  await fs.mkdir(dirname(a.projectPromptFile), { recursive: true });
  await fs.mkdir(dirname(b.projectPromptFile), { recursive: true });
  await fs.writeFile(a.projectPromptFile, "A-policy-中🙂\n");
  await fs.writeFile(b.projectPromptFile, "B-sentinel\n");
  await fs.writeFile(policyA, '{"includeGlobalPrompt":true}\n');
  await fs.writeFile(policyB, '{"includeGlobalPrompt":false}\n');
  process.env.PLANWEAVE_HOME = homeA;
  return { source, homeA, homeB, a, b, policyA, policyB };
}
function pauseResolve() {
  const entered = deferred(),
    resume = deferred();
  vi.mocked(fs.realpath).mockImplementationOnce(async (...args) => {
    entered.resolve();
    await resume.promise;
    return actual.realpath(...args);
  });
  return { entered, resume };
}

for (const input of ["root", "untrusted-workspace"] as const) {
  it.each([
    "write-prompt",
    "read-prompt",
    "read-bytes",
    "read-policy",
    "patch-policy"
  ] as const)(`binds ${input} %s to operation Home across actual resolution IO`, async (operation) => {
    const f = await fixture();
    const ref: PackageWorkspaceRef =
      input === "root"
        ? f.source
        : {
            ...f.a,
            planweaveHome: f.homeB,
            workspaceRoot: f.b.workspaceRoot,
            projectPromptFile: f.b.projectPromptFile
          };
    const pause = pauseResolve();
    const task =
      operation === "write-prompt"
        ? updateProjectPrompt(ref, "saved-A")
        : operation === "read-prompt"
          ? readProjectPrompt(ref)
          : operation === "read-bytes"
            ? readProjectPromptBytes(ref)
            : operation === "read-policy"
              ? readProjectPromptPolicy(ref)
              : updateProjectPromptPolicy(ref, {});
    await pause.entered.promise;
    process.env.PLANWEAVE_HOME = f.homeB;
    pause.resume.resolve();
    const result = await task;
    if (operation === "write-prompt") {
      expect(result).toBe("saved-A");
      expect(await actual.readFile(f.a.projectPromptFile, "utf8")).toBe("saved-A");
    } else if (operation === "read-prompt") expect(result).toBe("A-policy-中🙂\n");
    else if (operation === "read-bytes") expect(result).toBe(Buffer.byteLength("A-policy-中🙂\n"));
    else expect(result).toEqual({ includeGlobalPrompt: true });
    if (operation === "patch-policy") {
      expect(JSON.parse(await actual.readFile(f.policyA, "utf8"))).toEqual({
        includeGlobalPrompt: true
      });
      expect(vi.mocked(fs.rename).mock.calls.map((call) => call[1])).toEqual([f.policyA]);
    }
    expect(await actual.readFile(f.b.projectPromptFile, "utf8")).toBe("B-sentinel\n");
    expect(await actual.readFile(f.policyB, "utf8")).toBe('{"includeGlobalPrompt":false}\n');
  });
}

it("keeps policy read/patch/write failure in captured Home and preserves both committed files", async () => {
  const f = await fixture();
  const pause = pauseResolve();
  vi.mocked(fs.rename).mockRejectedValueOnce(
    Object.assign(new Error("rename failed"), { code: "EIO" })
  );
  const task = updateProjectPromptPolicy(f.source, { includeGlobalPrompt: false });
  const rejected = expect(task).rejects.toThrow("rename failed");
  await pause.entered.promise;
  process.env.PLANWEAVE_HOME = f.homeB;
  pause.resume.resolve();
  await rejected;
  expect(vi.mocked(fs.rename).mock.calls.map((call) => call[1])).toEqual([f.policyA]);
  expect(await actual.readFile(f.policyA, "utf8")).toBe('{"includeGlobalPrompt":true}\n');
  expect(await actual.readFile(f.policyB, "utf8")).toBe('{"includeGlobalPrompt":false}\n');
  expect((await actual.readdir(dirname(f.policyA))).sort()).toEqual([
    "project-prompt.md",
    "prompt-policy.json"
  ]);
});

it("does not read another Home's valid policy when captured policy is corrupt", async () => {
  const f = await fixture();
  await fs.writeFile(f.policyA, "invalid-json-A");
  const pause = pauseResolve();
  const task = updateProjectPromptPolicy(f.source, { includeGlobalPrompt: false });
  const rejected = expect(task).rejects.toThrow(SyntaxError);
  await pause.entered.promise;
  process.env.PLANWEAVE_HOME = f.homeB;
  pause.resume.resolve();
  await rejected;
  expect(await actual.readFile(f.policyA, "utf8")).toBe("invalid-json-A");
  expect(await actual.readFile(f.policyB, "utf8")).toBe('{"includeGlobalPrompt":false}\n');
  expect(fs.rename).not.toHaveBeenCalled();
});

it("retains Global Prompt's already captured Home path across directory IO", async () => {
  const f = await fixture();
  const entered = deferred(),
    resume = deferred();
  vi.mocked(fs.mkdir).mockImplementationOnce(async (...args) => {
    entered.resolve();
    await resume.promise;
    return actual.mkdir(...args);
  });
  const task = updateGlobalPrompt("global-A");
  await entered.promise;
  process.env.PLANWEAVE_HOME = f.homeB;
  resume.resolve();
  await expect(task).resolves.toBe("global-A");
  expect(await actual.readFile(join(f.homeA, "config", "global-prompt.md"), "utf8")).toBe(
    "global-A"
  );
  await expect(actual.stat(join(f.homeB, "config", "global-prompt.md"))).rejects.toMatchObject({
    code: "ENOENT"
  });
});

it.each([
  ["managed", "prompt"],
  ["external", "prompt"],
  ["managed", "enable"],
  ["external", "enable"],
  ["managed", "disable"],
  ["external", "disable"]
] as const)("checks the %s owner inside the real project lock for %s", async (type, operation) => {
  process.env.PLANWEAVE_HOME = join(root, "home");
  const project =
    type === "managed"
      ? await initManagedProject("Prompt admission")
      : await initOrOpenProject(root);
  const {
    projectId,
    createdAt,
    kind,
    rootPath,
    workspaceRoot,
    managedDirectoryIdentity,
    workspaceDirectoryIdentity
  } = project;
  const prompt = join(
    "policy",
    operation === "prompt" ? "project-prompt.md" : "prompt-policy.json"
  );
  if (operation !== "prompt")
    await actual.writeFile(
      join(workspaceRoot, prompt),
      JSON.stringify({ includeGlobalPrompt: operation === "disable" })
    );
  const original = await actual.readFile(join(workspaceRoot, prompt));
  const moved = join(root, "original");
  const entered = deferred();
  const release = deferred();
  const holding = locks.withProjectMutationLock(workspaceRoot, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const lock = vi.spyOn(locks, "withProjectMutationLock");
  const request = {
    projectRoot: rootPath,
    expectedIdentity: {
      projectId,
      createdAt,
      kind,
      rootPath,
      workspaceRoot,
      managedDirectoryIdentity,
      workspaceDirectoryIdentity
    }
  };
  const task =
    operation === "prompt"
      ? updateDesktopProjectPrompt({ ...request, markdown: "old draft" })
      : updateDesktopProjectPromptPolicy({
          ...request,
          patch: { includeGlobalPrompt: operation === "enable" }
        });
  const result = expect(task).rejects.toThrow("identity changed");
  try {
    await vi.waitFor(() => expect(lock).toHaveBeenCalledWith(workspaceRoot, expect.any(Function)));
    await actual.rename(workspaceRoot, moved);
    await actual.mkdir(workspaceRoot);
    await actual.copyFile(join(moved, "project.json"), join(workspaceRoot, "project.json"));
    if (operation === "enable") {
      await actual.mkdir(join(workspaceRoot, "policy"));
      await actual.writeFile(join(workspaceRoot, prompt), "not valid JSON");
    }
  } finally {
    lock.mockRestore();
    release.resolve();
    await holding;
    await result;
  }
  expect(await actual.readFile(join(moved, prompt))).toEqual(original);
  if (operation === "enable")
    expect(await actual.readFile(join(workspaceRoot, prompt), "utf8")).toBe("not valid JSON");
  else expect(await actual.readdir(workspaceRoot)).toEqual(["project.json"]);
});

it("rejects a catalog summary if the registered workspace changes during its read", async () => {
  process.env.PLANWEAVE_HOME = join(root, "home");
  const { workspaceRoot } = await initOrOpenProject(root);
  const capture = roots.captureProjectRootIdentity;
  const read = vi
    .spyOn(roots, "captureProjectRootIdentity")
    .mockImplementationOnce(async (path) => {
      const before = await capture(path);
      expect(path).toBe(workspaceRoot);
      const original = join(root, "moved");
      await actual.rename(path, original);
      await actual.cp(original, path, { recursive: true });
      return before;
    });
  try {
    await expect(listProjects()).rejects.toThrow("identity changed");
  } finally {
    read.mockRestore();
  }
});

for (const kind of ["managed", "external"] as const) {
  it.each([
    ["prompt", "mkdir"],
    ["policy", "mkdir"],
    ["policy", "read"],
    ["prompt", "temporary"],
    ["policy", "temporary"]
  ] as const)(`keeps both ${kind} workspaces unchanged when a %s save loses ownership after %s`, async (field, stage) => {
    process.env.PLANWEAVE_HOME = join(root, "home");
    const owner =
      kind === "managed" ? await initManagedProject("Commit owner") : await initOrOpenProject(root);
    const {
      projectId,
      createdAt,
      rootPath,
      workspaceRoot,
      managedDirectoryIdentity,
      workspaceDirectoryIdentity
    } = owner;
    const policy = join(workspaceRoot, "policy");
    const filename = field === "prompt" ? "project-prompt.md" : "prompt-policy.json";
    const file = (base: string) => join(base, "policy", filename);
    const moved = join(root, "moved");
    const backup = join(root, "backup");
    const original = Buffer.from(
      field === "prompt" ? "original\n" : '{"includeGlobalPrompt":true,"owner":"original"}\n'
    );
    const replacement = Buffer.from(
      field === "prompt" ? "keep backup\r\n" : '{"includeGlobalPrompt":true,"owner":"backup"}\n'
    );
    await actual.writeFile(file(workspaceRoot), original);
    await actual.cp(workspaceRoot, backup, { recursive: true });
    await actual.writeFile(file(backup), replacement);
    let swapped = false;
    let sentinel: string | undefined;
    async function swap() {
      if (swapped) return;
      swapped = true;
      await actual.rename(workspaceRoot, moved);
      await actual.rename(backup, workspaceRoot);
      if (stage === "temporary") {
        const temp = (await actual.readdir(join(moved, "policy"))).find((name) =>
          name.endsWith(".tmp")
        );
        if (!temp) throw new Error("temporary file was not created");
        sentinel = join(policy, temp);
        await actual.writeFile(sentinel, "unrelated");
      }
    }
    vi.mocked(fs.mkdir).mockImplementation(async (...args) => {
      const result = await actual.mkdir(...args);
      if (stage === "mkdir" && args[0] === policy) await swap();
      return result;
    });
    vi.mocked(fs.readFile).mockImplementation(async (...args) => {
      const result = await actual.readFile(...args);
      if (stage === "read" && args[0] === file(workspaceRoot)) await swap();
      return result;
    });
    vi.mocked(fs.writeFile).mockImplementation(async (...args) => {
      await actual.writeFile(...args);
      if (stage === "temporary" && (typeof args[0] !== "string" || args[0].startsWith(policy)))
        await swap();
    });
    const expectedIdentity = {
      projectId,
      createdAt,
      kind,
      rootPath,
      workspaceRoot,
      managedDirectoryIdentity,
      workspaceDirectoryIdentity
    };
    const request = { projectRoot: rootPath, expectedIdentity };
    const task =
      field === "prompt"
        ? updateDesktopProjectPrompt({ ...request, markdown: "draft" })
        : updateDesktopProjectPromptPolicy({ ...request, patch: { includeGlobalPrompt: false } });
    await expect(task).rejects.toMatchObject({ code: "project_prompt_owner_changed" });
    expect(swapped).toBe(true);
    expect(await actual.readFile(file(moved))).toEqual(original);
    expect(await actual.readFile(file(workspaceRoot))).toEqual(replacement);
    if (sentinel) {
      expect(await actual.readFile(sentinel, "utf8")).toBe("unrelated");
      expect((await actual.stat(join(moved, "policy", basename(sentinel)))).size).toBe(0);
    }
  });
}

it.each([
  "prompt",
  "policy"
])("preserves %s mode and refuses a symbolic link target", async (field) => {
  process.env.PLANWEAVE_HOME = join(root, "home");
  const project = await initManagedProject("Mode");
  const { workspaceRoot, rootPath } = project;
  const file = join(
    workspaceRoot,
    "policy",
    field === "prompt" ? "project-prompt.md" : "prompt-policy.json"
  );
  await actual.writeFile(file, field === "prompt" ? "old" : "{}");
  await actual.chmod(file, 0o640);
  const mode = (await actual.stat(file)).mode;
  const request = { projectRoot: rootPath, expectedIdentity: project };
  const save = () =>
    field === "prompt"
      ? updateDesktopProjectPrompt({ ...request, markdown: "saved" })
      : updateDesktopProjectPromptPolicy({ ...request, patch: { includeGlobalPrompt: false } });
  await save();
  expect((await actual.stat(file)).mode).toBe(mode);
  if (process.platform === "win32") return;
  const other = join(root, "other");
  await actual.rename(file, other);
  const before = await actual.readFile(other);
  await actual.symlink(other, file);
  await expect(save()).rejects.toMatchObject({ code: "project_prompt_owner_changed" });
  expect((await actual.lstat(file)).isSymbolicLink()).toBe(true);
  expect(await actual.readFile(other)).toEqual(before);
});

it.each([
  "prompt",
  "policy"
])("checks %s ownership again when a transient rename error triggers a retry", async (field) => {
  process.env.PLANWEAVE_HOME = join(root, "home");
  const project = await initManagedProject("Retry");
  const { workspaceRoot, rootPath } = project;
  const path = join("policy", field === "prompt" ? "project-prompt.md" : "prompt-policy.json");
  if (field === "policy")
    await actual.writeFile(
      join(workspaceRoot, path),
      '{"includeGlobalPrompt":true,"other":"unknown"}'
    );
  const backup = join(root, "backup");
  const moved = join(root, "original");
  const original = await actual.readFile(join(workspaceRoot, path));
  await actual.cp(workspaceRoot, backup, { recursive: true });
  await actual.writeFile(join(backup, path), "backup");
  const real = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(renameSync).mockImplementationOnce((temporary, destination) => {
    expect(destination).toBe(join(workspaceRoot, path));
    real.renameSync(workspaceRoot, moved);
    real.renameSync(backup, workspaceRoot);
    real.writeFileSync(temporary, "sentinel");
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  await expect(
    field === "prompt"
      ? updateDesktopProjectPrompt({
          projectRoot: rootPath,
          expectedIdentity: project,
          markdown: "new"
        })
      : updateDesktopProjectPromptPolicy({
          projectRoot: rootPath,
          expectedIdentity: project,
          patch: { includeGlobalPrompt: false }
        })
  ).rejects.toMatchObject({ code: "project_prompt_owner_changed" });
  expect(await actual.readFile(join(moved, path))).toEqual(original);
  expect(await actual.readFile(join(workspaceRoot, path), "utf8")).toBe("backup");
  const temporary = (await actual.readdir(join(moved, "policy"))).filter((name) =>
    name.endsWith(".tmp")
  );
  expect(temporary).toHaveLength(1);
  expect((await actual.stat(join(moved, "policy", temporary[0]))).size).toBe(0);
  expect(await actual.readFile(join(workspaceRoot, "policy", temporary[0]), "utf8")).toBe(
    "sentinel"
  );
});

it.each([
  "before",
  "canvas",
  "prompt",
  "policy",
  "publication",
  "Home"
] as const)("rejects snapshot ownership changes at %s", async (stage) => {
  process.env.PLANWEAVE_HOME = join(root, "home");
  const owner = await initManagedProject("Snapshot owner");
  const { rootPath, workspaceRoot } = owner;
  const copy = join(root, "copy");
  await actual.cp(workspaceRoot, copy, { recursive: true });
  await actual.writeFile(join(copy, "policy/project-prompt.md"), "Other workspace");
  let changed = false;
  const replace = () => {
    changed = true;
    if (stage === "Home") process.env.PLANWEAVE_HOME = join(root, "different");
    else {
      renameSync(workspaceRoot, join(root, "moved"));
      renameSync(copy, workspaceRoot);
    }
  };
  if (stage === "before") replace();
  const path = join(
    workspaceRoot,
    stage === "canvas"
      ? "project-graph.json"
      : stage === "policy"
        ? "policy/prompt-policy.json"
        : "policy/project-prompt.md"
  );
  await actual.writeFile(join(workspaceRoot, "policy/prompt-policy.json"), "{}");
  let bodyRead = false;
  vi.mocked(fs.readFile).mockImplementation(async (file, options) => {
    const text = await actual.readFile(file, options);
    if (file === path) bodyRead = true;
    if (
      !changed &&
      (stage === "publication"
        ? bodyRead && file === join(workspaceRoot, "project.json")
        : file === path)
    )
      replace();
    return text;
  });
  await expect(
    getDesktopProjectSnapshot(
      { projectRoot: rootPath, canvasId: "default" },
      projectInstanceIdentity(owner)
    )
  ).rejects.toMatchObject({ code: "project_read_owner_changed", kind: "conflict" });
  expect(changed).toBe(true);
});

it.each([
  ["policy/project-prompt.md", readDesktopProjectPrompt],
  ["policy/prompt-policy.json", readDesktopProjectPromptPolicy],
  ["project-graph.json", readDesktopActiveTaskCanvasId]
] as const)("refuses a late %s result from a replaced external workspace", async (file, read) => {
  process.env.PLANWEAVE_HOME = join(root, "home");
  const owner = await initOrOpenProject(root);
  const { workspaceRoot } = owner;
  const copy = join(root, "copy");
  await actual.writeFile(join(workspaceRoot, "policy/prompt-policy.json"), "{}");
  await actual.cp(workspaceRoot, copy, { recursive: true });
  let reads = 0;
  vi.mocked(fs.readFile).mockImplementation(async (path, options) => {
    const data = await actual.readFile(path, options);
    if (path === join(workspaceRoot, file) && ++reads === 1) {
      renameSync(workspaceRoot, join(root, "moved"));
      renameSync(copy, workspaceRoot);
    }
    return data;
  });
  await expect(read(owner.rootPath, projectInstanceIdentity(owner))).rejects.toMatchObject({
    code: "project_read_owner_changed"
  });
  expect(reads).toBe(1);
});

for (const field of ["prompt", "policy"]) {
  it.each([
    "queued",
    "temporary"
  ])(`retires a Desktop ${field} write when Home changes at %s`, async (stage) => {
    process.env.PLANWEAVE_HOME = join(root, "a");
    const other = join(root, "b");
    const project = await initOrOpenProject(root);
    const { workspaceRoot, rootPath } = project;
    const dir = join(workspaceRoot, "policy");
    const target = join(dir, field === "policy" ? "prompt-policy.json" : "project-prompt.md");
    if (field === "policy")
      await actual.writeFile(target, '{"includeGlobalPrompt":true,"other":42}');
    const original = await actual.readFile(target);
    const originalMode = (await actual.stat(target)).mode;
    const entered = deferred();
    const release = deferred();
    const holding = locks.withProjectMutationLock(workspaceRoot, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    let switched = false;
    const changeHome = () => {
      process.env.PLANWEAVE_HOME = other;
      switched = true;
    };
    vi.mocked(fs.writeFile).mockImplementation(async (...args) => {
      await actual.writeFile(...args);
      if (stage === "temporary" && typeof args[0] !== "string") changeHome();
    });
    const lock = vi.spyOn(locks, "withProjectMutationLock");
    const request = { projectRoot: rootPath, expectedIdentity: projectInstanceIdentity(project) };
    const task =
      field === "prompt"
        ? updateDesktopProjectPrompt({ ...request, markdown: "pending text" })
        : updateDesktopProjectPromptPolicy({ ...request, patch: { includeGlobalPrompt: false } });
    try {
      await vi.waitFor(() =>
        expect(lock).toHaveBeenCalledWith(workspaceRoot, expect.any(Function))
      );
      if (stage === "queued") changeHome();
    } finally {
      lock.mockRestore();
      release.resolve();
      await holding;
    }
    await expect(task).rejects.toMatchObject({
      kind: "conflict",
      code: "project_prompt_owner_changed"
    });
    expect(switched).toBe(true);
    expect(await actual.readFile(target)).toEqual(original);
    expect((await actual.stat(target)).mode).toBe(originalMode);
    expect((await actual.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    await expect(actual.stat(other)).rejects.toMatchObject({ code: "ENOENT" });
  });
}

it.each([
  "prompt",
  "policy"
])("keeps a final %s rename I/O error distinct from a workspace conflict", async (field) => {
  process.env.PLANWEAVE_HOME = join(root, "home");
  const project = await initManagedProject("Write failure");
  const dir = join(project.workspaceRoot, "policy");
  const file = join(dir, field === "prompt" ? "project-prompt.md" : "prompt-policy.json");
  if (field === "policy") await actual.writeFile(file, '{"includeGlobalPrompt":true,"other":42}');
  const before = await actual.readFile(file);
  const failure = Object.assign(new Error("Disk write failed"), { code: "EIO" });
  vi.mocked(renameSync).mockImplementationOnce((_, destination) => {
    expect(destination).toBe(file);
    throw failure;
  });
  const request = {
    projectRoot: project.rootPath,
    expectedIdentity: projectInstanceIdentity(project)
  };
  const pending =
    field === "prompt"
      ? updateDesktopProjectPrompt({ ...request, markdown: "new" })
      : updateDesktopProjectPromptPolicy({ ...request, patch: { includeGlobalPrompt: false } });
  await expect(pending).rejects.toBe(failure);
  expect(await actual.readFile(file)).toEqual(before);
  expect((await actual.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});
