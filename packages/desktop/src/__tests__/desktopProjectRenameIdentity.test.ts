import {
  compareProjectInstances,
  findManagedRenameProject,
  projectInstanceIdentity,
  sameProjectInstance
} from "@planweave-ai/runtime/browser";
import { project, renameFixtureProject } from "./helpers/desktopProjectFixtures";
import {
  createManagedProjectId,
  getProjectOverview,
  initManagedProject,
  initOrOpenProject,
  listProjects,
  openProject,
  renameProject,
  readProjectPromptPolicy
} from "@planweave-ai/runtime";
import type { IpcMainInvokeEvent } from "electron";
import {
  access,
  stat,
  cp,
  rename,
  writeFile,
  mkdir,
  mkdtemp,
  readFile,
  rm
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runtimeBridgeProjectHandlers } from "../main/runtimeBridgeProjectHandlers";

const event = {} as IpcMainInvokeEvent;
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "planweave-desktop-rename-"));
  vi.stubEnv("PLANWEAVE_HOME", join(directory, "home"));
  vi.stubEnv("PLANWEAVE_DESKTOP_SETTINGS_FILE", join(directory, "settings.json"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it.each([
  undefined,
  { createdAt: "not-a-timestamp", kind: "managed", rootPath: "relative", workspaceRoot: "/tmp" },
  {
    createdAt: "2026-12-11T00:00:00.000Z",
    kind: "managed",
    rootPath: "/tmp",
    workspaceRoot: "/tmp",
    managedDirectoryIdentity: { dev: 1, ino: 2 }
  }
])("refuses a project rename IPC with invalid expected identity %j", async (identity) => {
  const project = await initManagedProject("Managed before validation");
  const projectFile = join(project.workspaceRoot, "project.json");
  const before = await readFile(projectFile);

  await expect(
    Reflect.apply(runtimeBridgeProjectHandlers.renameProject, undefined, [
      event,
      project.projectId,
      "Invalid request destination",
      identity
    ])
  ).rejects.toThrow("expectedIdentity");
  expect(await readFile(projectFile)).toEqual(before);
});

it.each([
  "managed",
  "external"
] as const)("requires a %s directory identity when available and preserves creation time through IPC", async (kind) => {
  const sourceRoot = join(directory, "external-source");
  await mkdir(sourceRoot);
  const project =
    kind === "managed"
      ? await initManagedProject("Managed original")
      : await initOrOpenProject(sourceRoot);
  const { projectId, createdAt, rootPath, workspaceRoot } = project;

  const metadata = { createdAt, kind, rootPath, workspaceRoot };
  const previous = await readFile(join(workspaceRoot, "project.json"));
  await expect(
    runtimeBridgeProjectHandlers.renameProject(event, projectId, "Missing proof", metadata)
  ).rejects.toThrow("replaced");
  expect(await readFile(join(workspaceRoot, "project.json"))).toEqual(previous);
  const renamed = await runtimeBridgeProjectHandlers.renameProject(
    event,
    projectId,
    "Project renamed",
    {
      createdAt,
      kind,
      rootPath,
      workspaceRoot,
      managedDirectoryIdentity: project.managedDirectoryIdentity,
      workspaceDirectoryIdentity: project.workspaceDirectoryIdentity
    }
  );

  expect(await getProjectOverview(renamed.rootPath)).toMatchObject({
    projectId: renamed.projectId,
    name: "Project renamed",
    createdAt,
    kind,
    activeCanvasId: project.activeCanvasId
  });
  if (kind === "managed") {
    expect(project.managedDirectoryIdentity).toBeDefined();
    expect(renamed.managedDirectoryIdentity).toEqual(project.managedDirectoryIdentity);
    expect(renamed.workspaceRoot).not.toBe(workspaceRoot);
    await expect(access(workspaceRoot)).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    expect(renamed).toMatchObject({ projectId, rootPath, workspaceRoot });
  }
});

it("rejects a managed rename IPC when only the directory birth time differs", async () => {
  const project = await initManagedProject("Managed birth time");
  const { projectId, createdAt, kind, rootPath, workspaceRoot, managedDirectoryIdentity } = project;
  if (!managedDirectoryIdentity) throw new Error("Missing managed directory identity");
  const projectFile = join(workspaceRoot, "project.json");
  const before = await readFile(projectFile);
  const name = "Incorrect birth time destination";

  await expect(
    runtimeBridgeProjectHandlers.renameProject(event, projectId, name, {
      createdAt,
      kind,
      rootPath,
      workspaceRoot,
      managedDirectoryIdentity: {
        ...managedDirectoryIdentity,
        birthtimeMs: managedDirectoryIdentity.birthtimeMs + 1
      }
    })
  ).rejects.toThrow("Refresh the project list and start the rename again");

  expect(await readFile(projectFile)).toEqual(before);
  await expect(
    access(join(directory, "home", "projects", createManagedProjectId(name)))
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("validates the project prompt owner before writing a restored directory", async () => {
  const original = await initManagedProject("Prompt owner");
  const { projectId, createdAt, kind, rootPath, workspaceRoot, managedDirectoryIdentity } =
    original;
  expect(managedDirectoryIdentity).toBeDefined();
  const identity = {
    projectId,
    createdAt,
    kind,
    rootPath,
    workspaceRoot,
    managedDirectoryIdentity
  };
  const originalRoot = join(directory, "moved");
  const path = (root: string) => join(root, "policy", "project-prompt.md");
  const before = await readFile(path(rootPath));
  await rename(rootPath, originalRoot);
  await cp(originalRoot, rootPath, { recursive: true });
  const backup = Buffer.from("Keep backup\r\n");
  await writeFile(path(rootPath), backup);
  await expect(
    runtimeBridgeProjectHandlers.updateProjectPrompt(event, rootPath, "stale", identity)
  ).rejects.toThrow("replaced");
  for (const invalid of [undefined, { ...identity, managedDirectoryIdentity: { ino: 1 } }]) {
    await expect(
      Reflect.apply(runtimeBridgeProjectHandlers.updateProjectPrompt, undefined, [
        event,
        rootPath,
        "stale",
        invalid
      ])
    ).rejects.toThrow("expectedIdentity");
  }
  expect(await readFile(path(originalRoot))).toEqual(before);
  expect(await readFile(path(rootPath))).toEqual(backup);
  const copy = await getProjectOverview(rootPath);
  expect(copy.managedDirectoryIdentity).not.toEqual(managedDirectoryIdentity);
  await expect(
    runtimeBridgeProjectHandlers.updateProjectPrompt(event, rootPath, "fresh", {
      ...identity,
      managedDirectoryIdentity: copy.managedDirectoryIdentity
    })
  ).resolves.toBe("fresh");
  expect(await readFile(path(rootPath), "utf8")).toBe("fresh");
  expect(await readFile(path(originalRoot))).toEqual(before);
});

it("binds external prompt writes to the registry directory and refuses a same-metadata copy", async () => {
  const source = join(directory, "source");
  await mkdir(source);
  const first = await initOrOpenProject(source);
  const { projectId, kind, createdAt, rootPath, workspaceRoot } = first;
  const saved = join(directory, "moved");
  const prompt = join("policy", "project-prompt.md");
  const { dev, ino, birthtimeMs } = await stat(workspaceRoot);
  const identity = { projectId, kind, createdAt, rootPath, workspaceRoot };
  const summaries = [
    first,
    await initOrOpenProject(source),
    await openProject({ projectId }),
    await getProjectOverview(source),
    await renameProject(projectId, "Bravo"),
    ...(await listProjects())
  ];
  const original = await readFile(join(workspaceRoot, prompt));
  await rename(workspaceRoot, saved);
  await cp(saved, workspaceRoot, { recursive: true });
  const backup = Buffer.from("Preserve backup\r\n");
  await writeFile(join(workspaceRoot, prompt), backup);
  const write = runtimeBridgeProjectHandlers.updateProjectPrompt;
  await expect(
    write(event, rootPath, "stale", {
      ...identity,
      ...(first.workspaceDirectoryIdentity
        ? { workspaceDirectoryIdentity: first.workspaceDirectoryIdentity }
        : {})
    })
  ).rejects.toThrow("replaced");
  for (const summary of summaries) {
    expect(summary.managedDirectoryIdentity).toBeUndefined();
    expect(summary.workspaceDirectoryIdentity).toEqual({ dev, ino, birthtimeMs });
  }
  await expect(write(event, rootPath, "missing", identity)).rejects.toThrow("replaced");
  await expect(
    write(event, rootPath, "incorrect", {
      ...identity,
      workspaceDirectoryIdentity: { dev, ino, birthtimeMs: 0 }
    })
  ).rejects.toThrow("expectedIdentity");
  expect(await readFile(join(workspaceRoot, prompt))).toEqual(backup);
  const reopened = await openProject({ projectId });
  await expect(
    write(event, rootPath, "fresh", {
      ...identity,
      workspaceDirectoryIdentity: reopened.workspaceDirectoryIdentity
    })
  ).resolves.toBe("fresh");
  expect(await readFile(join(workspaceRoot, prompt), "utf8")).toBe("fresh");
  expect(await readFile(join(saved, prompt))).toEqual(original);
  expect((await stat(source)).ino).not.toBe(ino);
});

for (const kind of ["managed", "external"] as const) {
  for (const enable of [false, true]) {
    it.each([
      "present",
      "no file",
      "no directory"
    ])(`refuses ${kind} policy writes setting ${enable} on a restored copy with %s`, async (state) => {
      const source = join(directory, "source");
      await mkdir(source);
      const project =
        kind === "managed"
          ? await initManagedProject("Policy owner")
          : await initOrOpenProject(source);
      const {
        projectId,
        rootPath,
        workspaceRoot,
        createdAt,
        managedDirectoryIdentity,
        workspaceDirectoryIdentity
      } = project;
      const owner = {
        projectId,
        kind,
        rootPath,
        workspaceRoot,
        createdAt,
        managedDirectoryIdentity,
        workspaceDirectoryIdentity
      };
      const original = join(directory, "moved");
      const path = (root: string) => join(root, "policy", "prompt-policy.json");
      const existing = Buffer.from(`${JSON.stringify({ includeGlobalPrompt: !enable })}\r\n`);
      await writeFile(path(workspaceRoot), existing);
      await rename(workspaceRoot, original);
      await cp(original, workspaceRoot, {
        recursive: true,
        filter: (entry) =>
          entry !==
          (state === "no directory"
            ? join(original, "policy")
            : state === "no file"
              ? path(original)
              : "")
      });
      const backup = Buffer.from(
        `${JSON.stringify({ includeGlobalPrompt: !enable, otherSetting: 42 })}\n`
      );
      if (state === "present") await writeFile(path(workspaceRoot), backup);
      const save = runtimeBridgeProjectHandlers.updateProjectPromptPolicy;
      const patch = { includeGlobalPrompt: enable };
      await expect(save(event, rootPath, patch, owner)).rejects.toThrow("replaced");
      expect(await readFile(path(original))).toEqual(existing);
      if (state === "present") expect(await readFile(path(workspaceRoot))).toEqual(backup);
      else
        await expect(
          access(state === "no directory" ? join(workspaceRoot, "policy") : path(workspaceRoot))
        ).rejects.toMatchObject({ code: "ENOENT" });
      const copy = await openProject({ projectId });
      const fresh = {
        ...owner,
        managedDirectoryIdentity: copy.managedDirectoryIdentity,
        workspaceDirectoryIdentity: copy.workspaceDirectoryIdentity
      };
      await expect(Reflect.apply(save, undefined, [event, rootPath, patch])).rejects.toThrow(
        "expectedIdentity"
      );
      await expect(
        Reflect.apply(save, undefined, [event, rootPath, { includeGlobalPrompt: "false" }, fresh])
      ).rejects.toThrow("includeGlobalPrompt");
      await expect(save(event, rootPath, patch, fresh)).resolves.toEqual(patch);
      expect(await readProjectPromptPolicy(rootPath)).toEqual(patch);
      expect(JSON.parse(await readFile(path(workspaceRoot), "utf8"))).toEqual(
        state === "present" ? { ...patch, otherSetting: 42 } : patch
      );
      expect(await readFile(path(original))).toEqual(existing);
    });
  }
}

const evidence = { dev: 1, ino: 2, birthtimeMs: 3 };
const managedAt = (projectId: string, home = "/home-a") => ({
  ...project,
  projectId,
  kind: "managed" as const,
  sourceRoot: null,
  rootPath: `${home}/projects/${projectId}`,
  workspaceRoot: `${home}/projects/${projectId}`,
  managedDirectoryIdentity: evidence
});
const original = managedAt("original");
const missing = { ...original, managedDirectoryIdentity: undefined };
const moved = managedAt("moved");
const external = {
  ...project,
  workspaceRoot: "/home-a/projects/ext",
  workspaceDirectoryIdentity: evidence
};
const changed = { ...evidence, ino: 7 };
const replacement = { ...original, managedDirectoryIdentity: changed };

it.each([
  ["same", original, { ...original, name: "New" }, "same", true],
  ["other Home", original, managedAt("original", "/home-b"), "replaced", false],
  [
    "other creation",
    original,
    { ...original, createdAt: "2026-06-01T00:00:00.000Z" },
    "replaced",
    false
  ],
  [
    "other kind",
    original,
    { ...missing, kind: "external" as const, workspaceDirectoryIdentity: evidence },
    "replaced",
    false
  ],
  [
    "dev",
    original,
    { ...original, managedDirectoryIdentity: { ...evidence, dev: 4 } },
    "replaced",
    false
  ],
  ["ino", original, replacement, "replaced", false],
  [
    "birthtime",
    original,
    { ...original, managedDirectoryIdentity: { ...evidence, birthtimeMs: 8 } },
    "replaced",
    false
  ],
  ["moved", original, moved, "moved", false],
  ["missing expected", missing, original, "unverified", false],
  ["missing current", original, missing, "unverified", false],
  ["no reliable identity", missing, missing, "unverified", true],
  ["source link change", external, { ...external, sourceRoot: null }, "same", true],
  [
    "external copy",
    external,
    { ...external, workspaceDirectoryIdentity: changed },
    "replaced",
    false
  ],
  [
    "external move",
    external,
    { ...external, workspaceRoot: "/home-b/projects/ext" },
    "replaced",
    false
  ]
] as const)("matches instance and simulated write decisions for %s", (_, owner, current, result, writable) => {
  const expected = projectInstanceIdentity(owner);
  expect(compareProjectInstances(expected, current)).toBe(result);
  expect(sameProjectInstance(expected, current)).toBe(writable);
  const rename = () => renameFixtureProject(current, "Saved", expected);
  if (writable) expect(rename().name).toBe("Saved");
  else expect(rename).toThrow("replaced");
});

it("only resolves one matching managed instance inside the original registry", () => {
  const final = managedAt("final");
  expect(findManagedRenameProject([replacement, final], original, moved)).toBe(final);
  expect(findManagedRenameProject([final, moved], original, moved)).toBeNull();
  expect(findManagedRenameProject([moved], original, replacement)).toBeNull();
  expect(findManagedRenameProject([moved], original, missing)).toBeNull();
  expect(findManagedRenameProject([moved], missing, moved)).toBeNull();
  expect(findManagedRenameProject([managedAt("final", "/home-b")], original, moved)).toBeNull();
  expect(findManagedRenameProject([external], external, external)).toBeNull();
});

it.each([
  "managed",
  "external"
] as const)("binds snapshot, active canvas and direct %s reads to the same workspace", async (kind) => {
  const source = join(directory, "source");
  await mkdir(source);
  const project =
    kind === "managed"
      ? await initManagedProject("Desktop reads")
      : await initOrOpenProject(source);
  const { workspaceRoot, rootPath } = project;
  const identity = projectInstanceIdentity(project);
  const ref = { projectRoot: rootPath, canvasId: "default" };
  const api = runtimeBridgeProjectHandlers;
  const prompt = join(workspaceRoot, "policy/project-prompt.md");
  await writeFile(prompt, "");
  await expect(api.readProjectPrompt(event, rootPath, identity)).resolves.toBe("");
  await expect(api.getDesktopProjectSnapshot(event, ref, identity)).resolves.toMatchObject({
    projectPromptMarkdown: "",
    projectPromptPolicy: { includeGlobalPrompt: true }
  });
  await expect(api.getActiveTaskCanvasId(event, rootPath, identity)).resolves.toBe("default");
  await rename(prompt, `${prompt}.saved`);
  await expect(api.readProjectPrompt(event, rootPath, identity)).rejects.toMatchObject({
    code: "ENOENT",
    kind: "project_prompt_missing"
  });
  const partial = await api.getDesktopProjectSnapshot(event, ref, identity);
  expect(partial.projectPromptMarkdown).toBeNull();
  expect(partial).toHaveProperty("projectPromptMissing", true);
  expect(partial.diagnostics).toContainEqual(
    expect.objectContaining({ path: "projectPromptMarkdown", code: "desktop_snapshot_part_failed" })
  );
  expect(partial.graph).not.toBeNull();
  await mkdir(prompt);
  await expect(api.readProjectPrompt(event, rootPath, identity)).rejects.toMatchObject({
    code: "EISDIR"
  });
  expect(await api.getDesktopProjectSnapshot(event, ref, identity)).not.toHaveProperty(
    "projectPromptMissing"
  );
  await rename(prompt, `${prompt}.directory`);
  const policy = join(workspaceRoot, "policy");
  await rename(policy, `${policy}.saved`);
  await expect(api.readProjectPrompt(event, rootPath, identity)).rejects.toMatchObject({
    code: "ENOENT",
    kind: "project_prompt_missing"
  });
  expect(await api.getDesktopProjectSnapshot(event, ref, identity)).toHaveProperty(
    "projectPromptMissing",
    true
  );
  await expect(readFile(prompt)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(policy, "Not a folder");
  await expect(api.readProjectPrompt(event, rootPath, identity)).rejects.toMatchObject({
    code: "ENOTDIR"
  });
  expect(await api.getDesktopProjectSnapshot(event, ref, identity)).not.toHaveProperty(
    "projectPromptMissing"
  );
  await rename(policy, `${policy}.file`);
  await rename(`${policy}.saved`, policy);
  await writeFile(prompt, "Readable independently");
  await expect(
    api.getDesktopProjectSnapshot(event, { ...ref, canvasId: "unknown" }, identity)
  ).resolves.toMatchObject({ graph: null, projectPromptMarkdown: "Readable independently" });
  const old = join(directory, "moved");
  await rename(workspaceRoot, old);
  await cp(old, workspaceRoot, { recursive: true });
  await writeFile(prompt, "Replacement");
  for (const read of [
    () => api.readProjectPrompt(event, rootPath, identity),
    () => api.readProjectPromptPolicy(event, rootPath, identity),
    () => api.getActiveTaskCanvasId(event, rootPath, identity),
    () => api.getDesktopProjectSnapshot(event, ref, identity)
  ])
    await expect(read()).rejects.toMatchObject({
      kind: "conflict",
      code: "project_read_owner_changed"
    });
  const fresh = projectInstanceIdentity(await getProjectOverview(rootPath));
  await expect(api.readProjectPrompt(event, rootPath, fresh)).resolves.toBe("Replacement");
  await expect(api.getDesktopProjectSnapshot(event, ref, fresh)).resolves.toMatchObject({
    projectPromptMarkdown: "Replacement"
  });
  await expect(api.readProjectPromptPolicy(event, rootPath, fresh)).resolves.toEqual({
    includeGlobalPrompt: true
  });
});
