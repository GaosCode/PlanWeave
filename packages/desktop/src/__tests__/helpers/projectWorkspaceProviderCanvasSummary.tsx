import { act, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { deferred, projectSnapshot } from "./desktopProjectFixtures";
import { bridges, cachedProjection, locator } from "./projectWorkspaceProviderHarness";
import { mountHistory, other, restored, source } from "./projectWorkspaceHistoryFixture";

export function registerCanvasSummaryTests() {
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
    expect(ui.snapshot).toHaveBeenCalledExactlyOnceWith({
      projectRoot: source.rootPath,
      canvasId: restored.activeCanvasId
    });
    expect(active).toHaveBeenCalledExactlyOnceWith(source.rootPath);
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
    expect(write).toHaveBeenCalledExactlyOnceWith(source.rootPath, source.activeCanvasId);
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
