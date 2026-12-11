import { getProjectOverview, initManagedProject, initOrOpenProject } from "@planweave-ai/runtime";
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
  { createdAt: "not-a-timestamp", kind: "managed", rootPath: "relative", workspaceRoot: "/tmp" }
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
] as const)("renames a %s project through IPC while preserving its original creation time", async (kind) => {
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
    { createdAt, kind, rootPath, workspaceRoot }
  );

  expect(await getProjectOverview(renamed.rootPath)).toMatchObject({
    projectId: renamed.projectId,
    name: "Project renamed",
    createdAt,
    kind,
    activeCanvasId: project.activeCanvasId
  });
  if (kind === "managed") {
    expect(renamed.workspaceRoot).not.toBe(workspaceRoot);
    await expect(access(workspaceRoot)).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    expect(renamed).toMatchObject({ projectId, rootPath, workspaceRoot });
  }
});
