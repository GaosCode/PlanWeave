import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { deferred, projectSnapshot } from "./desktopProjectFixtures";
import { bridges, cachedProjection, locator } from "./projectWorkspaceProviderHarness";
import { mountHistory, other, restored, source } from "./projectWorkspaceHistoryFixture";

export function registerCanvasSummaryTests() {
  it.each([
    ["search", "resolve"],
    ["todo", "reject"],
    ["same view", "resolve"],
    ["back and forward", "reject"]
  ] as const)("keeps %s after a pending map read ends with %s", async (route, delivery) => {
    const ui = await mountHistory();
    const sidebar = () => ui.current().projectSidebar;
    const read = deferred<string>();
    bridges.desktop.target.getActiveTaskCanvasId = vi.fn().mockReturnValue(read.promise);
    if (route === "back and forward") {
      act(() => sidebar().setActiveView("todo"));
      act(() => sidebar().setActiveView("search"));
    }
    const map = sidebar().loadProject(source, undefined, {
      onOpened: () => sidebar().setActiveView("canvas-map")
    });
    if (route === "back and forward") {
      window.history.back();
      await waitFor(() => expect(ui.current().shell.activeView).toBe("todo"));
      window.history.forward();
      await waitFor(() => expect(ui.current().shell.activeView).toBe("search"));
    } else {
      act(() => sidebar().setActiveView(route === "same view" ? "graph" : route));
    }
    const view = ui.current().shell.activeView;
    ui.error.mockClear();
    await act(async () => {
      if (delivery === "resolve") read.resolve(restored.activeCanvasId!);
      else read.reject(new Error("retired map read"));
      await map;
    });
    expect(ui.current().shell.activeView).toBe(view);
    expect(ui.current().shell.selectedCanvasId).toBe(source.activeCanvasId);
    expect(ui.error).not.toHaveBeenCalledWith("retired map read");
  });

  it.each([
    "resolve",
    "reject"
  ] as const)("keeps the newer page while the selected project's graph load ends with %s", async (delivery) => {
    const ui = await mountHistory();
    const snapshot = deferred<ReturnType<typeof projectSnapshot>>();
    ui.snapshot.mockClear().mockReturnValueOnce(snapshot.promise);
    const sidebar = () => ui.current().projectSidebar;
    const watch = vi.fn().mockResolvedValue(undefined);
    bridges.desktop.target.watchPackageFiles = watch;
    const map = sidebar().loadProject(source, undefined, {
      onOpened: () => sidebar().setActiveView("canvas-map")
    });
    await waitFor(() => expect(ui.snapshot).toHaveBeenCalledOnce());
    act(() => sidebar().setActiveView("search"));
    ui.error.mockClear();
    await act(async () => {
      if (delivery === "resolve") snapshot.resolve(projectSnapshot());
      else snapshot.reject(new Error("retired map snapshot"));
      await map;
    });
    expect(ui.current().shell.activeView).toBe("search");
    expect(ui.error).not.toHaveBeenCalledWith("retired map snapshot");
    if (delivery === "resolve")
      expect(watch.mock.lastCall?.[0]).toMatchObject({ canvasId: source.activeCanvasId });
  });

  it("opens the authoritative canvas from a stale project tree without recording a selection", async () => {
    const ui = await mountHistory();
    const api = bridges.desktop.target;
    const active = vi.fn().mockResolvedValue(restored.activeCanvasId);
    const write = vi.fn().mockResolvedValue(source.activeCanvasId);
    api.getActiveTaskCanvasId = active;
    api.selectTaskCanvas = write;
    const overview = vi.fn();
    api.getProjectOverview = overview;
    await act(async () => ui.current().projectSidebar.loadProject(other, other.activeCanvasId));
    write.mockClear();
    expect(active).not.toHaveBeenCalled();
    const item = ui
      .current()
      .projectSidebar.projects.find((p) => p.projectId === source.projectId)!;
    expect(item.activeCanvasId).toBe(source.activeCanvasId);
    ui.snapshot.mockClear();
    const opened = vi.fn();
    await act(async () =>
      ui.current().projectSidebar.loadProject(item, undefined, { onOpened: opened })
    );
    expect(ui.current().shell.selectedCanvasId).toBe(restored.activeCanvasId);
    expect(ui.snapshot).toHaveBeenCalledExactlyOnceWith(
      {
        expectedIdentity: projectInstanceIdentity(source),
        projectRoot: source.rootPath,
        canvasId: restored.activeCanvasId
      },
      projectInstanceIdentity(source)
    );
    expect(active).toHaveBeenCalledExactlyOnceWith(
      source.rootPath,
      projectInstanceIdentity(source)
    );
    expect(opened).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(overview).not.toHaveBeenCalled();
  });

  it.each([
    "resolve",
    "reject"
  ] as const)("retires an old implicit read on newer explicit intent (%s)", async (outcome) => {
    const ui = await mountHistory();
    const read = deferred<string>();
    const api = bridges.desktop.target;
    api.getActiveTaskCanvasId = vi.fn().mockReturnValue(read.promise);
    const write = vi.fn().mockResolvedValue(source.activeCanvasId);
    api.selectTaskCanvas = write;
    const opened = vi.fn();
    const old = ui.current().projectSidebar.loadProject(other, undefined, { onOpened: opened });
    await act(async () => ui.current().projectSidebar.loadProject(source, source.activeCanvasId));
    ui.snapshot.mockClear();
    ui.error.mockClear();
    await act(async () => {
      if (outcome === "resolve") read.resolve("default");
      else read.reject(new Error("retired read"));
      await old;
    });
    expect(ui.current().shell.selectedProject?.rootPath).toBe(source.rootPath);
    expect(ui.current().shell.selectedCanvasId).toBe(source.activeCanvasId);
    expect(ui.snapshot).not.toHaveBeenCalled();
    expect(ui.error).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith(
      source.rootPath,
      source.activeCanvasId,
      projectInstanceIdentity(source)
    );
  });

  it.each([
    "ordinary failure",
    "unmount",
    "Workspace",
    "new implicit"
  ] as const)("retains authority after %s during implicit lookup", async (route) => {
    const ui = await mountHistory();
    const read = deferred<string>();
    const api = bridges.desktop.target;
    api.getActiveTaskCanvasId = vi
      .fn()
      .mockReturnValueOnce(read.promise)
      .mockResolvedValue(restored.activeCanvasId);
    const watch = vi.fn();
    api.watchPackageFiles = watch;
    const old = ui.current().projectSidebar.loadProject(other);
    if (route === "new implicit")
      await act(async () => ui.current().projectSidebar.loadProject(source));
    if (route === "unmount") ui.unmount();
    if (route === "Workspace") {
      bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn().mockResolvedValue({
        locator,
        status: "accepted",
        authorityMode: "offline_cache_readonly",
        readOnly: true,
        cachedAt: "2026-08-22T00:00:00.000Z",
        conflict: null,
        rejectCode: null,
        replica: cachedProjection()
      });
      act(() => ui.current().shell.openWorkspaceCanvasLocator(locator));
    }
    ui.error.mockClear();
    ui.snapshot.mockClear();
    watch.mockClear();
    await act(async () => {
      read.reject(new Error("selection read failed"));
      await old;
    });
    if (route === "ordinary failure") {
      expect(ui.error).toHaveBeenLastCalledWith("selection read failed");
      expect(ui.current().shell.selectedProject?.rootPath).toBe(source.rootPath);
      expect(ui.current().shell.selectedCanvasId).toBe(source.activeCanvasId);
    } else expect(ui.error).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
    expect(ui.snapshot).not.toHaveBeenCalled();
  });

  it("skips the older view callback if a new implicit choice arrives during its graph load", async () => {
    const ui = await mountHistory();
    const snapshot = deferred<ReturnType<typeof projectSnapshot>>();
    const disk = deferred<string>();
    const api = bridges.desktop.target;
    api.getActiveTaskCanvasId = vi
      .fn()
      .mockResolvedValueOnce(other.activeCanvasId)
      .mockReturnValueOnce(disk.promise);
    ui.snapshot.mockClear().mockReturnValueOnce(snapshot.promise);
    const oldView = vi.fn(),
      newView = vi.fn();
    const first = ui.current().projectSidebar.loadProject(other, undefined, { onOpened: oldView });
    await waitFor(() => expect(ui.snapshot).toHaveBeenCalledOnce());
    const second = ui
      .current()
      .projectSidebar.loadProject(source, undefined, { onOpened: newView });
    await act(async () => {
      snapshot.resolve(projectSnapshot());
      await first;
    });
    expect(oldView).not.toHaveBeenCalled();
    await act(async () => {
      disk.resolve(restored.activeCanvasId);
      await second;
    });
    expect(newView).toHaveBeenCalledOnce();
    expect(ui.current().shell.selectedCanvasId).toBe(restored.activeCanvasId);
  });

  it.each([
    "undo",
    "redo"
  ] as const)("rereads the project map canvas after a returned %s commits across a revisit", async (direction) => {
    const ui = await mountHistory();
    const api = bridges.desktop.target;
    const oldRead = deferred<string>();
    const command = deferred<{
      ok: boolean;
      committed?: { graphVersion: string };
      diagnostics: { message: string }[];
    }>();
    const redo = direction === "redo";
    const before = redo ? restored : source;
    const after = redo ? source : restored;
    const mutation = vi
      .fn()
      .mockReturnValueOnce(command.promise)
      .mockResolvedValue({
        ok: false,
        diagnostics: [{ message: "history empty" }]
      });
    api[redo ? "redoPlanGraphCommand" : "undoPlanGraphCommand"] = mutation;
    api.getProjectOverview = vi.fn().mockResolvedValue(after);
    await act(async () => ui.current().projectSidebar.loadProject(before, before.activeCanvasId));
    const invoke = () =>
      redo
        ? ui.current().graphWorkspace.handleRedoGraph()
        : ui.current().graphWorkspace.handleUndoGraph();
    const first = invoke();
    const second = invoke();
    await act(async () => {
      await second;
      await ui.current().projectSidebar.loadProject(other, other.activeCanvasId);
    });
    await act(async () => ui.current().projectSidebar.loadProject(before, before.activeCanvasId));
    const active = vi
      .fn()
      .mockReturnValueOnce(oldRead.promise)
      .mockResolvedValue(after.activeCanvasId);
    const opened = vi.fn();
    const write = vi.fn();
    const watch = vi.fn().mockResolvedValue(undefined);
    api.getActiveTaskCanvasId = active;
    api.selectTaskCanvas = write;
    api.watchPackageFiles = watch;
    const map = ui.current().projectSidebar.loadProject(before, undefined, { onOpened: opened });
    expect(active).toHaveBeenCalledOnce();
    await act(async () => {
      command.resolve(
        redo
          ? {
              ok: false,
              committed: { graphVersion: "saved" },
              diagnostics: [{ message: "late diagnostic" }]
            }
          : { ok: true, diagnostics: [] }
      );
      await first;
    });
    expect(ui.current().shell.selectedCanvasId).toBe(after.activeCanvasId);
    expect(opened).not.toHaveBeenCalled();
    ui.error.mockClear();
    await act(async () => {
      if (redo) oldRead.reject(new Error("invalidated read"));
      else oldRead.resolve(before.activeCanvasId!);
      await map;
    });
    expect(active.mock.calls).toEqual([
      [source.rootPath, projectInstanceIdentity(source)],
      [source.rootPath, projectInstanceIdentity(source)]
    ]);
    expect(ui.current().shell.selectedCanvasId).toBe(after.activeCanvasId);
    expect(opened).toHaveBeenCalledOnce();
    expect(watch.mock.lastCall?.[0]).toMatchObject({
      projectRoot: source.rootPath,
      canvasId: after.activeCanvasId
    });
    expect(write).not.toHaveBeenCalled();
    expect(ui.error).not.toHaveBeenCalledWith("invalidated read");
  });

  it.each([
    "another commit",
    "explicit",
    "Workspace",
    "unmount"
  ] as const)("keeps the current owner during a repeated lookup with %s", async (route) => {
    const ui = await mountHistory();
    const api = bridges.desktop.target;
    const first = deferred<{ ok: boolean }>();
    const second = deferred<{ ok: boolean }>();
    api.undoPlanGraphCommand = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    api.getProjectOverview = vi.fn().mockResolvedValue(source);
    const oldCommand = ui.current().graphWorkspace.handleUndoGraph();
    const nextCommand = ui.current().graphWorkspace.handleUndoGraph();
    await act(async () => ui.current().projectSidebar.loadProject(other, other.activeCanvasId));
    const old = deferred<string>();
    const retry = deferred<string>();
    const active = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(retry.promise)
      .mockResolvedValue(source.activeCanvasId);
    api.getActiveTaskCanvasId = active;
    const opened = vi.fn();
    const map = ui.current().projectSidebar.loadProject(source, undefined, { onOpened: opened });
    await act(async () => {
      first.resolve({ ok: true });
      await oldCommand;
      old.resolve(source.activeCanvasId!);
    });
    expect(active).toHaveBeenCalledTimes(2);
    if (route === "explicit")
      await act(async () => ui.current().projectSidebar.loadProject(other, other.activeCanvasId));
    if (route === "Workspace") {
      bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn().mockResolvedValue({
        locator,
        status: "accepted",
        authorityMode: "offline_cache_readonly",
        readOnly: true,
        cachedAt: "2026-08-22T00:00:00.000Z",
        conflict: null,
        rejectCode: null,
        replica: cachedProjection()
      });
      act(() => ui.current().shell.openWorkspaceCanvasLocator(locator));
    }
    if (route === "unmount") ui.unmount();
    ui.snapshot.mockClear();
    ui.error.mockClear();
    await act(async () => {
      second.resolve({ ok: true });
      await nextCommand;
      retry.reject(new Error("stale retry"));
      await map;
    });
    expect(ui.error).not.toHaveBeenCalledWith("stale retry");
    if (route === "another commit") {
      expect(active.mock.calls).toEqual([
        [source.rootPath, projectInstanceIdentity(source)],
        [source.rootPath, projectInstanceIdentity(source)],
        [source.rootPath, projectInstanceIdentity(source)]
      ]);
      expect(ui.current().shell.selectedProject?.projectId).toBe(source.projectId);
      expect(ui.current().shell.selectedCanvasId).toBe(source.activeCanvasId);
      expect(opened).toHaveBeenCalledOnce();
    } else {
      expect(active).toHaveBeenCalledTimes(2);
      expect(ui.snapshot).not.toHaveBeenCalled();
      expect(opened).not.toHaveBeenCalled();
    }
  });

  it("retains the implicit map intent if a prior history command commits during the snapshot load", async () => {
    const ui = await mountHistory();
    const api = bridges.desktop.target;
    const mutation = deferred<{ ok: boolean }>();
    const loading = deferred<ReturnType<typeof projectSnapshot>>();
    api.undoPlanGraphCommand = vi.fn().mockReturnValue(mutation.promise);
    api.getProjectOverview = vi.fn().mockResolvedValue(restored);
    const old = ui.current().graphWorkspace.handleUndoGraph();
    await act(async () => ui.current().projectSidebar.loadProject(other, other.activeCanvasId));
    const active = vi
      .fn()
      .mockResolvedValueOnce(source.activeCanvasId)
      .mockResolvedValue(restored.activeCanvasId);
    api.getActiveTaskCanvasId = active;
    ui.snapshot.mockClear().mockReturnValueOnce(loading.promise);
    const opened = vi.fn();
    const map = ui.current().projectSidebar.loadProject(source, undefined, { onOpened: opened });
    await waitFor(() =>
      expect(ui.snapshot).toHaveBeenCalledExactlyOnceWith(
        {
          expectedIdentity: projectInstanceIdentity(source),
          projectRoot: source.rootPath,
          canvasId: source.activeCanvasId
        },
        projectInstanceIdentity(source)
      )
    );
    await act(async () => {
      mutation.resolve({ ok: true });
      await old;
      loading.resolve(projectSnapshot());
      await map;
    });
    expect(active).toHaveBeenCalledTimes(2);
    expect(ui.current().shell.selectedCanvasId).toBe(restored.activeCanvasId);
    expect(opened).toHaveBeenCalledOnce();
  });

  it.each([
    "different project",
    "uncommitted failure"
  ] as const)("completes a single implicit read across a %s", async (reason) => {
    const ui = await mountHistory();
    const api = bridges.desktop.target;
    const mutation = deferred<{ ok: boolean; diagnostics: { message: string }[] }>();
    const old = deferred<string>();
    api.undoPlanGraphCommand = vi.fn().mockReturnValue(mutation.promise);
    api.getProjectOverview = vi.fn().mockResolvedValue(source);
    const operation = ui.current().graphWorkspace.handleUndoGraph();
    const active = vi.fn().mockReturnValue(old.promise);
    api.getActiveTaskCanvasId = active;
    const target = reason === "different project" ? other : source;
    const opened = vi.fn();
    const map = ui.current().projectSidebar.loadProject(target, undefined, { onOpened: opened });
    await act(async () => {
      mutation.resolve({ ok: reason === "different project", diagnostics: [{ message: "empty" }] });
      await operation;
      old.resolve(target.activeCanvasId!);
      await map;
    });
    expect(active).toHaveBeenCalledExactlyOnceWith(
      target.rootPath,
      projectInstanceIdentity(target)
    );
    expect(opened).toHaveBeenCalledOnce();
    expect(ui.current().shell.selectedProject?.projectId).toBe(target.projectId);
  });

  it("lets the latest implicit navigation finish across an older history-driven canvas open", async () => {
    const ui = await mountHistory();
    const disk = deferred<string>();
    const oldOverview = deferred<typeof source>();
    const api = bridges.desktop.target;
    api.undoPlanGraphCommand = vi.fn().mockResolvedValue({ ok: true });
    const overview = vi.fn().mockReturnValue(oldOverview.promise);
    api.getProjectOverview = overview;
    api.getActiveTaskCanvasId = vi.fn().mockReturnValue(disk.promise);
    const undo = ui.current().graphWorkspace.handleUndoGraph();
    await waitFor(() => expect(overview).toHaveBeenCalledOnce());
    const navigate = ui.current().projectSidebar.loadProject(other);
    await act(async () => {
      oldOverview.resolve(restored);
      await undo;
    });
    expect(ui.current().shell.selectedCanvasId).toBe(restored.activeCanvasId);
    await act(async () => {
      disk.resolve(other.activeCanvasId!);
      await navigate;
    });
    expect(ui.current().shell.selectedProject?.rootPath).toBe(other.rootPath);
  });
}
