import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { deferred, projectSnapshot } from "./desktopProjectFixtures";
import { bridges } from "./projectWorkspaceProviderHarness";
import { mountHistory, other, restored, source } from "./projectWorkspaceHistoryFixture";

export function registerHistoryRevisitTests() {
  it.each([
    "undo",
    "redo"
  ] as const)("reconciles a %s committed after returning to its project", async (direction) => {
    const ui = await mountHistory();
    const response = deferred<object>();
    const initial = direction === "undo" ? source : restored;
    const committed = direction === "undo" ? restored : source;
    const history = bridges.desktop.target;
    const run = vi
      .fn()
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce({
        ok: false,
        diagnostics: [{ message: "current history failure" }]
      });
    history[direction === "undo" ? "undoPlanGraphCommand" : "redoPlanGraphCommand"] = run;
    const overview = vi.fn().mockResolvedValue(committed);
    history.getProjectOverview = overview;
    const open = (p: typeof source) =>
      act(async () => ui.current().shell.loadProject(p, p.activeCanvasId));
    await open(initial);
    const action =
      direction === "undo"
        ? ui.current().graphWorkspace.handleUndoGraph
        : ui.current().graphWorkspace.handleRedoGraph;
    const first = action();
    await open(other);
    await open(initial);
    const record = vi.fn();
    history.selectTaskCanvas = record;
    await act(async () =>
      direction === "undo"
        ? ui.current().graphWorkspace.handleUndoGraph()
        : ui.current().graphWorkspace.handleRedoGraph()
    );
    expect(ui.error).toHaveBeenLastCalledWith("current history failure");
    expect(run).toHaveBeenCalledTimes(2);
    await act(async () => {
      response.resolve(
        direction === "undo"
          ? { ok: true }
          : {
              ok: false,
              committed: { graphVersion: "restored-version" },
              diagnostics: [{ message: "retired warning" }]
            }
      );
      await first;
    });
    expect(overview).toHaveBeenCalledExactlyOnceWith(source.rootPath);
    expect(ui.current().shell.selectedCanvasId).toBe(committed.activeCanvasId);
    expect(ui.snapshot).toHaveBeenLastCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(source),
        projectRoot: source.rootPath,
        canvasId: committed.activeCanvasId
      },
      projectInstanceIdentity(source)
    );
    expect(ui.error).toHaveBeenLastCalledWith("current history failure");
    expect(ui.error).not.toHaveBeenCalledWith("retired warning");
    expect(record).not.toHaveBeenCalled();
  });

  it("waits for the revisited canvas selection to finish before reading its committed history", async () => {
    const ui = await mountHistory();
    const response = deferred<{ ok: true }>();
    const loading = deferred<ReturnType<typeof projectSnapshot>>();
    const read = vi.fn().mockResolvedValue(restored);
    bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockReturnValue(response.promise);
    bridges.desktop.target.getProjectOverview = read;
    const retired = ui.current().graphWorkspace.handleUndoGraph();
    await act(async () => ui.current().shell.loadProject(other, other.activeCanvasId));
    ui.snapshot.mockReturnValueOnce(loading.promise);
    let opening: Promise<void>;
    act(() => {
      opening = ui.current().shell.loadProject(source, source.activeCanvasId);
    });
    await waitFor(() => expect(ui.current().shell.selectedProject?.rootPath).toBe(source.rootPath));
    expect(ui.current().shell.projectLoading).toBe(true);
    await act(async () => {
      response.resolve({ ok: true });
      await retired;
    });
    expect(read).not.toHaveBeenCalled();
    await act(async () => {
      loading.resolve(projectSnapshot());
      await opening;
    });
    await waitFor(() => expect(ui.current().shell.selectedCanvasId).toBe(restored.activeCanvasId));
    expect(read).toHaveBeenCalledExactlyOnceWith(source.rootPath);
  });

  it("reads again on a second revisit while the first reconciliation is still in flight", async () => {
    const ui = await mountHistory();
    const response = deferred<{ ok: true }>();
    const firstRead = deferred<typeof source>();
    const overview = vi.fn().mockReturnValueOnce(firstRead.promise).mockResolvedValue(restored);
    bridges.desktop.target.getProjectOverview = overview;
    bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockReturnValue(response.promise);
    const operation = ui.current().graphWorkspace.handleUndoGraph();
    const open = (p: typeof source) => act(async () => ui.current().shell.loadProject(p));
    await open(other);
    await open(source);
    response.resolve({ ok: true });
    await waitFor(() => expect(overview).toHaveBeenCalledOnce());
    await open(other);
    await open(source);
    await waitFor(() => expect(ui.current().shell.selectedCanvasId).toBe(restored.activeCanvasId));
    await act(async () => {
      firstRead.resolve(source);
      await operation;
    });
    expect(overview).toHaveBeenCalledTimes(2);
    expect(ui.current().shell.selectedCanvasId).toBe(restored.activeCanvasId);
  });

  it.each([
    "resolve",
    "reject"
  ] as const)("retires the fresh overview after the revisited project is left (%s)", async (outcome) => {
    const ui = await mountHistory();
    const response = deferred<object>();
    const overview = deferred<typeof source>();
    bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockReturnValueOnce(response.promise);
    const read = vi.fn().mockReturnValue(overview.promise);
    bridges.desktop.target.getProjectOverview = read;
    const operation = ui.current().graphWorkspace.handleUndoGraph();
    const open = (p: typeof source) =>
      act(async () => ui.current().shell.loadProject(p, p.activeCanvasId));
    await open(other);
    await open(source);
    response.resolve({ ok: true });
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    await open(other);
    ui.error.mockClear();
    ui.snapshot.mockClear();
    await act(async () => {
      if (outcome === "resolve") overview.resolve(restored);
      else overview.reject(new Error("retired read"));
      await operation;
    });
    expect(ui.current().shell.selectedProject?.rootPath).toBe(other.rootPath);
    expect(ui.snapshot).not.toHaveBeenCalled();
    expect(ui.error).not.toHaveBeenCalled();
  });
}
