import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getRuntimeBridgeMocks,
  resetRuntimeBridgeMocks,
  restoreRuntimeBridgeEnv
} from "./support/runtimeBridgeTestHarness.js";

import { desktopBridgeInvokeChannels } from "../shared/ipcChannels.js";
import { needsWorkspaceOwner, workspaceWritePolicy } from "../shared/workspaceWritePolicy.js";
import { withProjectMutationLock } from "../../../runtime/src/fs/withProjectMutationLock.js";

const checkpoints = vi.hoisted(() => ({
  lock: vi.fn<() => void>(),
  cleanup: vi.fn<(path: string) => Promise<void>>(),
  staged: vi.fn<(path: string) => Promise<void>>()
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rm: async (...args: Parameters<typeof fs.rm>) => {
      if (typeof args[0] === "string" && basename(args[0]).startsWith(".planweave-publication-"))
        await checkpoints.cleanup(args[0]);
      return fs.rm(...args);
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      try {
        return await fs.rename(...args);
      } catch (error) {
        if (String(args[1]).includes("/project-locks/")) checkpoints.lock();
        throw error;
      }
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      await fs.writeFile(...args);
      if (typeof args[0] === "string" && args[0].endsWith(".tmp"))
        await checkpoints.staged(args[0]);
    }
  };
});

beforeEach(async () => {
  await resetRuntimeBridgeMocks();
  vi.doUnmock("@planweave-ai/runtime");
});

afterEach(async () => {
  checkpoints.staged.mockReset();
  checkpoints.cleanup.mockReset();
  checkpoints.lock.mockReset();
  vi.unstubAllGlobals();
  await restoreRuntimeBridgeEnv();
});

async function disk(root: string) {
  const paths = await readdir(root, { recursive: true });
  const hashes: Record<string, string> = {};
  for (const name of paths.sort()) {
    const path = join(root, name);
    if ((await stat(path)).isFile())
      hashes[name] = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
  }
  const pkg = join(root, "canvases", "default", "package");
  return {
    hashes,
    canvas: JSON.parse(await readFile(join(root, "project-graph.json"), "utf8")).canvases[0].title,
    title: JSON.parse(await readFile(join(pkg, "manifest.json"), "utf8")).nodes[0].title,
    prompt: await readFile(join(pkg, "nodes", "T-ORIGINAL-TASK", "prompt.md"), "utf8")
  };
}

async function start(kind: "managed" | "external", twoBlocks = false) {
  const { electronMock } = getRuntimeBridgeMocks();
  const base = electronMock.userDataDir;
  const source = join(base, "source");
  await mkdir(source);
  const runtime = await import("@planweave-ai/runtime");
  const { registerRuntimeBridgeHandlers } = await import("../main/runtimeBridgeHandlers");
  registerRuntimeBridgeHandlers();
  await import("../preload/preload");
  const { bridge, desktopCanvasReference } = await import("../renderer/bridge");
  if (!bridge) throw new Error("Desktop bridge missing");
  const project =
    kind === "managed"
      ? await runtime.initManagedProject("Managed")
      : await runtime.initOrOpenProject(source);
  const ref = desktopCanvasReference(project, "default");
  const ws = await runtime.resolveTaskCanvasWorkspace(project.rootPath, "default");
  expect(
    await runtime.addTaskNode(ws, {
      title: "Original task",
      promptMarkdown: "Existing instructions",
      acceptance: ["Saved"],
      blockTypes: twoBlocks ? ["implementation", "implementation"] : ["implementation"]
    })
  ).toMatchObject({ ok: true });
  const graph = await runtime.getGraphViewModel(ws);
  const task = graph.tasks[0];
  if (!task?.promptHash) throw new Error("Expected an editable fixture task");
  await runtime.saveDesktopLayout(ws, {
    version: "desktop-layout/v1",
    projectId: ws.id,
    nodes: [{ nodeId: task.taskId, x: 60, y: 80 }],
    updatedAt: new Date(0).toISOString()
  });
  const root = project.workspaceRoot;
  const original = join(base, "original");
  const edit = (operation: "title" | "prompt" | "canvas") => {
    if (operation === "title")
      return bridge.updateTaskTitle(ref, task.taskId, "Stale title edit", {
        baseTitle: task.title
      });
    if (operation === "prompt")
      return bridge.updateTaskPrompt(ref, task.taskId, "Stale task instructions", {
        baseGraphVersion: graph.graphVersion,
        basePromptHash: task.promptHash
      });
    return bridge.renameTaskCanvas(
      project.rootPath,
      "default",
      "Stale canvas rename",
      projectInstanceIdentity(project)
    );
  };
  const backup = join(base, "backup");
  await cp(root, backup, { recursive: true });
  const replace = async () => {
    await rename(root, original);
    await rename(backup, root);
  };
  return {
    root,
    original,
    edit,
    replace,
    project,
    bridge,
    runtime,
    desktopCanvasReference,
    electronMock
  };
}

it("classifies every bridge method and refuses missing workspace credentials", async () => {
  const { electronMock, project } = await start("managed");
  expect(Object.keys(workspaceWritePolicy).sort()).toEqual(
    Object.keys(desktopBridgeInvokeChannels).sort()
  );
  for (const method of Object.keys(workspaceWritePolicy) as (keyof typeof workspaceWritePolicy)[]) {
    if (!needsWorkspaceOwner(method)) continue;
    const handler = electronMock.handlers.get(desktopBridgeInvokeChannels[method]);
    if (!handler) throw new Error(method);
    const request = { projectRoot: project.rootPath, canvasId: "default" };
    const rule = workspaceWritePolicy[method];
    if (rule === "canvas") {
      await expect(
        Promise.resolve().then(() => handler(null, { ...request, inspector: true })),
        method
      ).rejects.toThrow(/expected object|invalid input/i);
    }
    const first =
      rule === "root"
        ? project.rootPath
        : rule === "id"
          ? project.projectId
          : rule === "inspector"
            ? { canvas: request }
            : request;
    await expect(
      Promise.resolve().then(() => handler(null, first)),
      method
    ).rejects.toThrow(/expected object|unrecognized|invalid input|run ID/i);
  }
});

describe.each(["managed", "external"] as const)("workspace write owners for %s", (kind) => {
  for (const point of ["ipc", "lock", "publication"] as const) {
    it.each([
      "title",
      "prompt",
      "canvas"
    ] as const)(`protects %s when a backup replaces its workspace at ${point}`, async (operation) => {
      const { root, original, edit, replace, electronMock } = await start(kind);
      const before = await disk(root);
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let held: Promise<void> | undefined;
      if (point === "ipc") {
        const channel =
          desktopBridgeInvokeChannels[
            operation === "title"
              ? "updateTaskTitle"
              : operation === "prompt"
                ? "updateTaskPrompt"
                : "renameTaskCanvas"
          ];
        const handler = electronMock.handlers.get(channel);
        if (!handler) throw new Error(channel);
        electronMock.handlers.set(channel, async (...args) => {
          entered.resolve();
          await gate.promise;
          return handler(...args);
        });
      } else if (point === "lock") {
        const ready = Promise.withResolvers<void>();
        held = withProjectMutationLock(root, async () => {
          ready.resolve();
          await gate.promise;
        });
        await ready.promise;
        checkpoints.lock.mockImplementationOnce(() => entered.resolve());
      } else {
        checkpoints.staged.mockImplementation(async (path) => {
          if (
            !basename(path).startsWith(
              operation === "canvas" ? ".project-graph.json." : ".manifest.json."
            )
          )
            return;
          entered.resolve();
          await gate.promise;
        });
      }
      const transient: Record<string, string> = {};
      const result = Promise.allSettled([edit(operation)]);
      try {
        await Promise.race([
          entered.promise,
          result.then(() => {
            throw new Error(`Write completed before ${point}`);
          })
        ]);
        const during = await disk(root);
        for (const [path, hash] of Object.entries(during.hashes)) {
          if (!(path in before.hashes)) {
            expect(path).toMatch(
              /^canvases\/default\/\.planweave\.lock\/lease-v2-[^/]+\/holder\.json$/
            );
            expect(JSON.parse(await readFile(join(root, path), "utf8")).pid).toBe(process.pid);
            transient[path] = hash;
          }
        }
        await replace();
      } finally {
        gate.resolve();
        await held;
      }
      const [attempt] = await result;
      expect(attempt).toMatchObject({ status: "rejected", reason: { kind: "conflict" } });
      expect(await disk(original)).toEqual({
        ...before,
        hashes: { ...before.hashes, ...transient }
      });
      expect(await disk(root)).toEqual(before);
      if (point === "publication") {
        await rename(root, `${root}-copy`);
        await rename(original, root);
        const accepted = await edit(operation);
        if (operation !== "canvas") expect(accepted).toMatchObject({ ok: true });
        expect((await disk(root))[operation]).toContain("Stale");
        expect(await disk(`${root}-copy`)).toEqual(before);
      }
    });
  }
  it("checks the copy source and reserves a distinct managed destination", async () => {
    const { root, original, replace, bridge, project, runtime } = await start(kind);
    const owner = projectInstanceIdentity(project);
    const copy = (name: string) =>
      bridge.createProjectFromTaskCanvas(project.rootPath, "default", { name }, owner);
    const target = await copy("Valid destination");
    expect(target.workspaceRoot).not.toBe(root);
    expect((await disk(target.workspaceRoot)).title).toBe("Original task");
    const before = await disk(root);
    await replace();
    await expect(copy("Wrong destination")).rejects.toMatchObject({ kind: "conflict" });
    expect((await runtime.listProjects()).map((entry) => entry.name)).not.toContain(
      "Wrong destination"
    );
    expect(await disk(original)).toEqual(before);
    expect(await disk(root)).toEqual(before);
  });
  it("leaves a copied lock untouched and only retires the drained original lease", async () => {
    const { root, original, edit } = await start(kind);
    let moved = false;
    checkpoints.staged.mockImplementation(async (path) => {
      if (moved || !basename(path).startsWith(".manifest.json.")) return;
      moved = true;
      await rename(root, original);
      await cp(original, root, { recursive: true });
    });
    await expect(edit("title")).rejects.toMatchObject({ kind: "conflict" });
    expect(moved).toBe(true);
    const copy = await disk(root);
    const lease = Object.keys(copy.hashes).find((path) => path.endsWith("/holder.json"));
    expect(lease).toBeDefined();
    expect(copy).toEqual(await disk(original));
    const replacement = `${root}-copy`;
    await rename(root, replacement);
    await rename(original, root);
    expect(await edit("title")).toMatchObject({ ok: true });
    expect(Object.keys((await disk(root)).hashes)).not.toContain(lease);
    expect(await disk(replacement)).toEqual(copy);
  });
  it("accepts an explicit new edit after reopening the restored instance", async () => {
    const { root, original, replace, bridge, project, runtime, desktopCanvasReference } =
      await start(kind);
    const before = await disk(root);
    await replace();
    const reopened = await runtime.openProject({ projectId: project.projectId });
    expect(
      await bridge.updateTaskTitle(
        desktopCanvasReference(reopened, "default"),
        "T-ORIGINAL-TASK",
        "New owner",
        { baseTitle: before.title }
      )
    ).toMatchObject({ ok: true });
    expect((await disk(root)).title).toBe("New owner");
    expect(await disk(original)).toEqual(before);
  });
  it.each([
    "title",
    "prompt",
    "canvas"
  ] as const)("rejects %s edits after restoration of an identical backup", async (operation) => {
    const { root, original, edit } = await start(kind);
    const before = await disk(root);
    const inode = (await stat(root)).ino;
    await rename(root, original);
    await cp(original, root, { recursive: true });
    expect((await stat(root)).ino).not.toBe(inode);
    expect(await disk(root)).toEqual(before);
    const [attempt] = await Promise.allSettled([edit(operation)]);
    expect(await disk(original)).toEqual(before);
    expect.soft(await disk(root)).toEqual(before);
    expect(attempt).toMatchObject({ status: "rejected", reason: { kind: "conflict" } });
  });
  it.each([
    "title",
    "prompt",
    "canvas"
  ] as const)("accepts %s edits to the original instance", async (operation) => {
    const { root, edit } = await start(kind);
    const before = await disk(root);
    const result = await edit(operation);
    if (operation !== "canvas") expect(result).toMatchObject({ ok: true });
    const saved = await disk(root);
    expect(saved).not.toEqual(before);
    expect(saved[operation]).toContain(
      {
        title: "Stale title edit",
        prompt: "Stale task instructions",
        canvas: "Stale canvas rename"
      }[operation]
    );
  });
});

it.each([
  "managed",
  "external"
] as const)("binds Task Workspace edits through IPC to the opened %s instance", async (kind) => {
  process.env.PLANWEAVE_HOME = join(
    await realpath(getRuntimeBridgeMocks().electronMock.userDataDir),
    "planweave-home"
  );
  const { project, root, bridge, runtime, original, replace, electronMock } = await start(kind);
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<body/>", { url: "https://localhost/" });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("Event", dom.window.Event);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { renderHook, act, waitFor } = await import("@testing-library/react/pure");
  const { useTaskWorkspaceController } = await import(
    "../renderer/task-workspace/useTaskWorkspaceController"
  );
  const { useAppViewHistory } = await import("../renderer/hooks/useAppViewHistory");
  const { agentEndpointCatalog } = await import("./helpers/taskWorkspaceControllerHarness");
  const projectRoot = project.rootPath;
  const taskId = "T-ORIGINAL-TASK";
  const block = `${taskId}#B-001`;
  const canvasId = "default";
  const methods = [
    "updateTaskPrompt",
    "updateBlockPrompt",
    "updateTaskExecutor",
    "updateBlockExecutor"
  ] as const;
  const writes: unknown[] = [];
  for (const method of methods) {
    const channel = desktopBridgeInvokeChannels[method];
    const handler = electronMock.handlers.get(channel);
    if (!handler) throw new Error(method);
    electronMock.handlers.set(channel, (event, ...args) => {
      writes.push([method, args[0]]);
      return handler(event, ...args);
    });
  }
  const saveAgentEndpointPreference = vi.fn(async () => undefined);
  const { result, rerender, unmount } = renderHook(
    ({ owner, home }) => {
      const [, , history] = useAppViewHistory("graph");
      const controller = useTaskWorkspaceController({
        agentEndpointCatalog,
        agentEndpointPreferences: {},
        api: bridge,
        history,
        planweaveHome: home,
        promptAuthority: {
          expectedIdentity: owner,
          workspaceRoot: root,
          projectRoot,
          canvasLocator: { kind: "local", projectId: project.projectId, canvasId }
        },
        selectedWorkspaceRoot: root,
        saveAgentEndpointPreference
      });
      return { history, controller };
    },
    { initialProps: { owner: projectInstanceIdentity(project), home: electronMock.userDataDir } }
  );
  try {
    act(() =>
      result.current.history.openTaskWorkspace({ projectRoot, canvasId, taskId }, { view: "graph" })
    );
    const ready = () =>
      waitFor(() =>
        expect(result.current.controller.status, result.current.controller.error ?? "").toBe(
          "ready"
        )
      );
    await ready();
    const controller = result.current.controller;
    const ref = { projectRoot, canvasId, expectedIdentity: projectInstanceIdentity(project) };
    const body = (await bridge.getTaskDetail(ref, taskId)).promptMarkdown;
    const blockBody = (await bridge.getBlockDetail(ref, block)).promptMarkdown;
    const draft = controller.getPromptDraft(null, body, controller.saveTaskPrompt);
    draft.edit("Draft for original");
    await replace();
    const copies = await Promise.all([disk(root), disk(original)]);
    await act(async () => {
      await draft.save();
    });
    expect(draft.getSnapshot()).toMatchObject({ draft: "Draft for original", status: "error" });
    await expect(
      controller.saveBlockPrompt(block, { baseMarkdown: blockBody, markdown: "Original block" })
    ).rejects.toThrow();
    await expect(controller.saveTaskAgentEndpoint("local:codex")).rejects.toThrow();
    await expect(controller.saveBlockAgentEndpoint(block, "local:codex")).rejects.toThrow();
    expect(writes).toEqual(methods.map((method) => [method, ref]));
    expect(await Promise.all([disk(root), disk(original)])).toEqual(copies);
    const replacement = (await runtime.listProjects()).find(
      (p) => p.projectId === project.projectId
    );
    if (!replacement) throw new Error("Missing restored project");
    const owner = projectInstanceIdentity(replacement);
    expect(owner).not.toEqual(ref.expectedIdentity);
    rerender({ owner, home: electronMock.userDataDir });
    await ready();
    expect(draft.getSnapshot()).toMatchObject({ draft: "Draft for original", status: "retired" });
    await draft.save();
    await controller.saveTaskAgentEndpoint("local:codex");
    expect(await controller.saveTaskPrompt({ baseMarkdown: body, markdown: "Late" })).toBe(
      "retired"
    );
    expect(saveAgentEndpointPreference).not.toHaveBeenCalled();
    expect(writes).toHaveLength(4);
    const next = { ...ref, expectedIdentity: owner };
    await act(async () => {
      expect(
        await result.current.controller.saveTaskPrompt({ baseMarkdown: body, markdown: "New task" })
      ).toBe("saved");
      expect(
        await result.current.controller.saveBlockPrompt(block, {
          baseMarkdown: blockBody,
          markdown: "New block"
        })
      ).toBe("saved");
      await result.current.controller.saveTaskAgentEndpoint("local:codex");
      await result.current.controller.saveBlockAgentEndpoint(block, "local:codex");
    });
    expect(writes.slice(4)).toEqual(methods.map((method) => [method, next]));
    expect(await bridge.getTaskDetail(next, taskId)).toMatchObject({
      promptMarkdown: "New task",
      executor: "codex"
    });
    expect(await bridge.getBlockDetail(next, block)).toMatchObject({
      promptMarkdown: "New block",
      executor: "codex"
    });
    expect(await disk(original)).toEqual(copies[1]);
    const previous = result.current.controller;
    rerender({ owner, home: `${electronMock.userDataDir}-other` });
    await previous.saveBlockAgentEndpoint(block, "local:manual");
    expect(await previous.saveTaskPrompt({ baseMarkdown: "New task", markdown: "Late" })).toBe(
      "retired"
    );
    expect(saveAgentEndpointPreference).toHaveBeenCalledTimes(2);
    expect(writes).toHaveLength(8);
  } finally {
    unmount();
    dom.window.close();
  }
}, 20000);

describe.each(["managed", "external"] as const)("destructive publication in %s", (kind) => {
  describe.each(["home", "replacement", "io", "success"] as const)("%s", (event) => {
    it.each([
      "remove",
      "undo",
      "redo",
      "block",
      "reset",
      "quarantine"
    ] as const)("publishes all or none for %s", async (action) => {
      const base = await realpath(getRuntimeBridgeMocks().electronMock.userDataDir);
      const home = join(base, "planweave-home");
      process.env.PLANWEAVE_HOME = home;
      const { root, original, project, bridge, runtime, desktopCanvasReference, replace } =
        await start(kind, action === "block");
      const ref = desktopCanvasReference(project, "default");
      const owner = projectInstanceIdentity(project);
      const undo = () => bridge.undoPlanGraphCommand(ref, owner);
      if (action === "undo") expect(await undo()).toMatchObject({ ok: true });
      if (action === "redo") {
        expect(await bridge.removeTaskNode(ref, "T-ORIGINAL-TASK")).toMatchObject({ ok: true });
        expect(await undo()).toMatchObject({ ok: true });
      }
      const other =
        action === "quarantine"
          ? await runtime.createTaskCanvas(project.rootPath, { name: "Other" })
          : null;
      const active = await runtime.resolveTaskCanvasWorkspace(project.rootPath, "default");
      const savedResult = join(active.resultsDir, "saved.txt");
      await mkdir(active.resultsDir, { recursive: true });
      await writeFile(savedResult, "prior result");
      const before = await disk(root);
      const backup = await disk(join(base, "backup"));
      const { DesktopSettingsStore } = await import("../main/desktopSettingsStore");
      const settings = new DesktopSettingsStore(join(base, "settings.json"));
      const target = other
        ? ".project-graph.json."
        : event === "io" && action === "reset"
          ? ".package.canvas-instance.json."
          : ".manifest.json.";
      let staged = false;
      checkpoints.staged.mockImplementation(async (path) => {
        if (staged || !basename(path).startsWith(target)) return;
        staged = true;
        expect((await stat(path)).size).toBeGreaterThan(0);
        if (event === "home") await settings.mergePatch({ planweaveHome: join(home, "another") });
        if (event === "replacement") await replace();
        if (event === "io") await rename(path, join(base, "interrupted.tmp"));
      });
      const perform = async () => {
        if (action === "undo") return undo();
        if (action === "redo") return bridge.redoPlanGraphCommand(ref, owner);
        if (action === "block") return bridge.removeBlock(ref, "T-ORIGINAL-TASK#B-001");
        if (action === "remove") return bridge.removeTaskNode(ref, "T-ORIGINAL-TASK");
        return bridge.removeTaskCanvas(project.rootPath, other?.canvasId ?? "default", owner);
      };
      const [result] = await Promise.allSettled([perform()]);
      expect(
        staged,
        result.status === "rejected" ? String(result.reason) : JSON.stringify(result)
      ).toBe(true);
      expect(
        (await readdir(dirname(root))).filter((entry) =>
          entry.startsWith(".planweave-publication-")
        )
      ).toEqual([]);
      if (event === "success") {
        expect(result).toMatchObject({ status: "fulfilled" });
        const current = await runtime.resolveTaskCanvasWorkspace(project.rootPath, "default");
        const tasks = (await runtime.getGraphViewModel(current)).tasks;
        expect(tasks).toHaveLength(other || action === "block" ? 1 : 0);
        if (action === "block")
          expect(tasks[0]?.blocks.map((block) => block.blockId)).toEqual(["B-002"]);
        if (action === "reset") {
          expect(current.packageStorageIdentity).not.toBe(active.packageStorageIdentity);
          expect(await readdir(current.resultsDir)).toEqual([]);
        } else {
          expect(current.packageStorageIdentity).toBe(active.packageStorageIdentity);
          expect(await readFile(savedResult, "utf8")).toBe("prior result");
        }
        expect(
          (await runtime.listTaskCanvases(project.rootPath)).map((item) => item.canvasId)
        ).toEqual(["default"]);
        if (action === "remove" || action === "block") {
          expect(await undo()).toMatchObject({ ok: true });
          expect((await disk(root)).prompt).toEqual(before.prompt);
          expect(await bridge.redoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
          expect((await runtime.getGraphViewModel(current)).tasks).toHaveLength(
            action === "block" ? 1 : 0
          );
        }
        return;
      }
      if (event === "replacement") expect(await disk(root)).toEqual(backup);
      const restored = event === "replacement" ? original : root;
      const paths = await readdir(restored, { recursive: true });
      expect.soft(paths.filter((path) => path.endsWith(".tmp"))).toEqual([]);
      expect.soft(Object.keys(before.hashes).filter((path) => !paths.includes(path))).toEqual([]);
      expect(result).toMatchObject({
        status: "rejected",
        reason: {
          message: expect.stringMatching(event === "io" ? /ENOENT/ : /moved, removed, or replaced/)
        }
      });
      if (event === "replacement") {
        await rename(root, `${root}-backup`);
        await rename(original, root);
      } else if (event === "home") await settings.mergePatch({ planweaveHome: home });
      const after = await disk(root);
      for (const path of Object.keys(after.hashes)) {
        if (event === "replacement" && path.includes("/.planweave.lock/")) {
          expect(path).toMatch(
            /^canvases\/default\/\.planweave\.lock\/lease-v2-[^/]+\/holder\.json$/
          );
          expect(JSON.parse(await readFile(join(root, path), "utf8")).pid).toBe(process.pid);
          delete after.hashes[path];
        }
      }
      expect(after).toEqual(before);
      const current = await runtime.resolveTaskCanvasWorkspace(project.rootPath, "default");
      expect((await runtime.getGraphViewModel(current)).tasks[0]?.title).toBe(before.title);
    });
  });
});

describe.each(["managed", "external"] as const)("equivalent Home paths for %s", (kind) => {
  async function openAlias() {
    const base = await realpath(getRuntimeBridgeMocks().electronMock.userDataDir);
    const physical = join(base, "planweave-home");
    const alias = physical.replace(/^\/private\/var\/folders\//, "/var/folders/");
    await mkdir(physical);
    if (alias === physical) {
      process.env.PLANWEAVE_HOME = join(base, "home-alias");
      await symlink(physical, process.env.PLANWEAVE_HOME, "junction");
    } else process.env.PLANWEAVE_HOME = alias;
    const started = await start(kind);
    const { project, edit, runtime, desktopCanvasReference, root } = started;
    expect(await edit("title")).toMatchObject({ ok: true });
    const canonical = await realpath(root);
    expect(canonical).not.toBe(root);
    const opened = await runtime.openProject({ rootPath: await realpath(project.rootPath) });
    expect(projectInstanceIdentity(opened)).toEqual(projectInstanceIdentity(project));
    expect((await stat(opened.workspaceRoot)).ino).toBe((await stat(canonical)).ino);
    return {
      ...started,
      owner: projectInstanceIdentity(opened),
      ref: desktopCanvasReference(opened, "default")
    };
  }

  it("reopens the same registration and advances the existing history cursor in both directions", async () => {
    const { project, bridge, runtime, root, owner, ref } = await openAlias();
    const { log } = await runtime.createSqlitePlanGraphStore({ projectRoot: project.rootPath });
    const prior = await log.latestUndoable();
    expect(prior).toBeTruthy();
    expect(await bridge.undoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
    expect((await disk(root)).title).toBe("Original task");
    expect((await log.latestRedoable())?.id).toBe(prior?.id);
    expect(await bridge.redoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
    expect((await disk(root)).title).toBe("Stale title edit");
    expect((await log.latestUndoable())?.id).toBe(prior?.id);
    expect(await log.latestRedoable()).toBeNull();
  });

  it("accepts a selection with the same registered identity", async () => {
    const { bridge, runtime, owner, project } = await openAlias();
    const other = await runtime.createTaskCanvas(project.rootPath, { name: "Other" });
    expect(await bridge.selectTaskCanvas(project.rootPath, other.canvasId, owner)).toBe(
      other.canvasId
    );
  });

  it("does not undo into a restored copy with the same registration", async () => {
    const { bridge, root, original, owner, ref } = await openAlias();
    const before = await disk(root);
    await rename(root, original);
    await cp(original, root, { recursive: true });
    expect((await stat(root)).ino).not.toBe((await stat(original)).ino);
    await expect(bridge.undoPlanGraphCommand(ref, owner)).rejects.toThrow(/removed, or replaced/);
    expect(await disk(root)).toEqual(before);
    expect(await disk(original)).toEqual(before);
  });

  it("rejects the old Home generation after leaving and returning during undo", async () => {
    const { bridge, root, owner, ref, electronMock } = await openAlias();
    const before = await disk(root);
    const { DesktopSettingsStore } = await import("../main/desktopSettingsStore");
    const { captureDesktopInspectorHome } = await import("../main/desktopInspectorHome");
    const settings = new DesktopSettingsStore(join(electronMock.userDataDir, "settings.json"));
    const home = captureDesktopInspectorHome();
    let switched = false;
    checkpoints.staged.mockImplementation(async (path) => {
      if (switched || !basename(path).startsWith(".manifest.json.")) return;
      switched = true;
      await settings.mergePatch({ planweaveHome: join(electronMock.userDataDir, "second") });
      captureDesktopInspectorHome();
      await settings.mergePatch({ planweaveHome: home.home });
      expect(captureDesktopInspectorHome().generation).toBeGreaterThan(home.generation);
    });
    await expect(bridge.undoPlanGraphCommand(ref, owner)).rejects.toThrow(/removed, or replaced/);
    expect(switched).toBe(true);
    expect(await disk(root)).toEqual(before);
  });
});

describe.each(["managed", "external"] as const)("publication cleanup in %s", (kind) => {
  it.for([
    "read-only",
    "writable",
    "late-abort",
    "late-reset",
    "late-delete"
  ] as const)("distinguishes refusal from committed cleanup failure for %s", async (scenario, context) => {
    if (scenario !== "writable" && (process.platform === "win32" || process.getuid?.() === 0))
      context.skip("Requires POSIX directory permissions enforced for the current user");
    const { root, project, bridge, runtime, desktopCanvasReference } = await start(kind);
    const owner = projectInstanceIdentity(project);
    const ref = desktopCanvasReference(project, "default");
    const ws = await runtime.resolveTaskCanvasWorkspace(project.rootPath, "default");
    const folder = join(ws.resultsDir, "report");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "saved.txt"), "Existing result");
    const { log } = await runtime.createSqlitePlanGraphStore({ projectRoot: project.rootPath });
    const prior = await log.latestUndoable();
    expect(prior).toBeTruthy();
    const before = await disk(root);
    const late = scenario.startsWith("late-");
    const aborted = scenario === "late-abort";
    const refused = scenario === "read-only" || aborted;
    if (aborted)
      checkpoints.staged.mockImplementation(async (path) => {
        if (basename(path).startsWith(".package.canvas-instance.json."))
          await rename(path, join(dirname(root), "interrupted.tmp"));
      });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let stage = "";
    if (late)
      checkpoints.cleanup.mockImplementationOnce(async (path) => {
        stage = path;
        const blocked = join(path, "report");
        await mkdir(blocked);
        await writeFile(join(blocked, "saved.txt"), "Late result");
        await chmod(blocked, 0o555);
      });
    try {
      if (scenario === "read-only") await chmod(folder, 0o555);
      const deleting = scenario === "late-delete";
      const operation = deleting
        ? bridge.removeTaskNode(ref, "T-ORIGINAL-TASK")
        : bridge.removeTaskCanvas(project.rootPath, "default", owner);
      if (refused) {
        await expect(operation).rejects.toThrow(aborted ? /ENOENT/ : /EACCES/);
        expect(await disk(root)).toEqual(before);
      } else if (deleting) {
        await expect(operation).resolves.toMatchObject({ ok: true });
      } else {
        await expect(operation).resolves.toMatchObject([{ canvasId: "default" }]);
      }
      const remnants = (await readdir(dirname(root))).filter((entry) =>
        entry.startsWith(".planweave-publication-")
      );
      if (late) {
        expect(remnants).toEqual([basename(stage)]);
        expect(error).toHaveBeenCalledWith(
          expect.stringContaining(
            `${aborted ? "aborted" : "committed"} at '${root}', but cleanup failed at '${stage}'`
          ),
          expect.objectContaining({ code: "EACCES" })
        );
      } else expect(remnants).toEqual([]);
      await runtime.openProject({ projectId: project.projectId });
      const current = await runtime.resolveTaskCanvasWorkspace(project.rootPath, "default");
      expect(
        (await runtime.getDesktopProjectSnapshot(ref, owner)).graph.tasks.map((t) => t.title)
      ).toEqual(refused ? ["Original task"] : []);
      if (deleting) {
        expect((await log.latestUndoable())?.id).not.toBe(prior?.id);
        expect(await bridge.undoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
        expect((await disk(root)).prompt).toBe(before.prompt);
      } else expect(await log.latestUndoable()).toEqual(prior);
      if (refused || deleting) {
        expect(current.packageStorageIdentity).toBe(ws.packageStorageIdentity);
        expect(await readFile(join(folder, "saved.txt"), "utf8")).toBe("Existing result");
      } else {
        expect(current.packageStorageIdentity).not.toBe(ws.packageStorageIdentity);
        expect(await readdir(current.resultsDir)).toEqual([]);
        expect(await readdir(current.packageDir)).toEqual(["manifest.json"]);
        expect(JSON.parse(await readFile(current.manifestFile, "utf8")).nodes).toEqual([]);
        expect(JSON.parse(await readFile(current.stateFile, "utf8"))).toMatchObject({ tasks: {} });
      }
    } finally {
      error.mockRestore();
      if (scenario === "read-only") await chmod(folder, 0o755);
      if (stage) await chmod(join(stage, "report"), 0o755);
    }
  });
});
