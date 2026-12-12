import {
  createManagedProjectId,
  getProjectOverview,
  initManagedProject,
  initOrOpenProject
} from "@planweave-ai/runtime";
import type { IpcMainInvokeEvent } from "electron";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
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
  ["managed", "with a directory identity", true],
  ["managed", "with metadata only", false],
  ["external", "with metadata only", false]
] as const)("renames a %s project through IPC %s while preserving its original creation time", async (kind, _identityDescription, includeDirectoryIdentity) => {
  const sourceRoot = join(directory, "external-source");
  await mkdir(sourceRoot);
  const project =
    kind === "managed"
      ? await initManagedProject("Managed original")
      : await initOrOpenProject(sourceRoot);
  const { projectId, createdAt, rootPath, workspaceRoot } = project;

  const renamed = await runtimeBridgeProjectHandlers.renameProject(
    event,
    projectId,
    "Project renamed",
    {
      createdAt,
      kind,
      rootPath,
      workspaceRoot,
      ...(includeDirectoryIdentity
        ? { managedDirectoryIdentity: project.managedDirectoryIdentity }
        : {})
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
