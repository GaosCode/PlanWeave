/* @vitest-environment jsdom */
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, waitFor } from "@testing-library/react";
import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deferred,
  project,
  projectSnapshot,
  successfulFileSync
} from "./helpers/desktopProjectFixtures";
import {
  expectScope,
  harness,
  otherProject,
  registerSelectionSummaryTests
} from "./helpers/desktopCanvasSelectionHarness";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";
import { registerDesktopHistoryOwnershipTests } from "./helpers/desktopHistoryOwnership";

afterEach(cleanupRendererTestEnvironment);
registerDesktopHistoryOwnershipTests();
registerSelectionSummaryTests();

describe("failed local canvas selection", () => {
  const error = new Error("canvas selection timed out");
  const failedCanvas = "canvas-unavailable";

  function startOpen(
    h: Awaited<ReturnType<typeof harness>>,
    target: DesktopProjectSummary,
    canvasId?: string,
    onOpened?: () => void
  ) {
    let opening!: Promise<unknown>;
    act(() => {
      opening = h.result.current.local
        .openLocalProject(target, canvasId, { onOpened })
        .catch((caught: unknown) => caught);
    });
    return opening;
  }

  it.each([
    false,
    true
  ])("recovers the persisted canvas after failure with changed view %s", async (viewChanged) => {
    const h = await harness();
    const pending = deferred<string>();
    const onOpened = vi.fn();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(pending.promise);
    const opening = startOpen(h, project, failedCanvas, onOpened);
    if (viewChanged) h.view.version += 1;
    await act(async () => {
      pending.reject(error);
      expect(await opening).toBeUndefined();
    });
    expectScope(h, project, "canvas-main");
    expect(h.setError).toHaveBeenLastCalledWith(error.message);
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      failedCanvas,
      projectInstanceIdentity(project)
    );
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectRoot: project.rootPath, canvasId: "canvas-main" })
    );
    expect(onOpened).not.toHaveBeenCalled();
  });

  it.each([
    ["selection", "reject"],
    ["active canvas", "resolve"],
    ["active canvas", "reject"],
    ["snapshot", "resolve"],
    ["snapshot", "reject"],
    ["watch", "resolve"],
    ["watch", "reject"]
  ] as const)("keeps the newer project when an old %s operation settles with %s", async (phase, outcome) => {
    const h = await harness();
    const select = deferred<string>();
    const active = deferred<string>();
    const snapshot = deferred<ReturnType<typeof projectSnapshot>>();
    const watch = deferred<void>();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(select.promise);
    const readActive = vi.mocked(h.bridge.getActiveTaskCanvasId);
    const readSnapshot = vi.mocked(h.bridge.getDesktopProjectSnapshot);
    const register = vi.mocked(h.bridge.watchPackageFiles);
    if (phase === "active canvas") readActive.mockReturnValueOnce(active.promise);
    if (phase === "snapshot") readSnapshot.mockReturnValueOnce(snapshot.promise);
    if (phase === "watch") register.mockClear().mockReturnValueOnce(watch.promise);
    const onOpened = vi.fn();
    const opening = startOpen(h, project, failedCanvas, onOpened);
    if (phase !== "selection") {
      await act(async () => select.reject(error));
      if (phase === "watch") await waitFor(() => expect(register).toHaveBeenCalledOnce());
      else await waitFor(() => expect(readActive).toHaveBeenCalledOnce());
    }
    const target = otherProject();
    await act(async () => h.result.current.local.openLocalProject(target, "canvas-new"));
    h.setError("new error");
    const newestWatch = register.mock.lastCall;
    await act(async () => {
      if (phase === "selection") select.reject(error);
      if (phase === "active canvas" && outcome === "resolve") active.resolve("canvas-main");
      if (phase === "snapshot" && outcome === "resolve") snapshot.resolve(projectSnapshot());
      if (phase === "watch" && outcome === "resolve") watch.resolve();
      if (phase !== "selection" && outcome === "reject") {
        const response =
          phase === "active canvas" ? active : phase === "snapshot" ? snapshot : watch;
        response.reject(new Error("old recovery failed"));
      }
      await opening;
    });
    expectScope(h, target, "canvas-new");
    expect(h.setError).toHaveBeenLastCalledWith("new error");
    expect(register.mock.lastCall).toBe(newestWatch);
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("reports the original selection error when recovery cannot read the active canvas", async () => {
    const h = await harness();
    const onOpened = vi.fn();
    vi.mocked(h.bridge.selectTaskCanvas).mockRejectedValueOnce(error);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockRejectedValueOnce(
      new Error("active canvas unavailable")
    );
    const opening = startOpen(h, project, failedCanvas, onOpened);
    await act(async () => expect(await opening).toBeUndefined());
    expect(h.setError).toHaveBeenLastCalledWith(`${error.message}\nactive canvas unavailable`);
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledOnce();
    expect(h.bridge.watchPackageFiles).toHaveBeenCalledTimes(1);
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("finishes the current recovery while a new implicit opening is still reading its canvas", async () => {
    const h = await harness();
    const oldRead = deferred<string>();
    const newRead = deferred<string>();
    const read = vi.mocked(h.bridge.getActiveTaskCanvasId);
    read.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    vi.mocked(h.bridge.selectTaskCanvas).mockRejectedValueOnce(error);
    const oldOpen = startOpen(h, project, failedCanvas);
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    const target = otherProject();
    const newOpen = startOpen(h, target);
    await act(async () => {
      oldRead.resolve("canvas-main");
      await oldOpen;
    });
    expectScope(h, project, "canvas-main");
    expect(h.bridge.watchPackageFiles).toHaveBeenCalledTimes(2);
    await act(async () => {
      newRead.resolve("canvas-new");
      expect(await newOpen).toBeUndefined();
    });
    expectScope(h, target, "canvas-new");
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledOnce();
  });
});

describe("Desktop selection intent before IPC", () => {
  it.each([
    "canvas",
    "project",
    "ABA"
  ] as const)("does not load or clear a newer selection after a late %s IPC", async (mode) => {
    const h = await harness();
    const old = deferred<string>();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(old.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = h.result.current.session.openProject(project, "canvas-a");
    });
    const target = mode === "project" ? otherProject() : project;
    await act(async () => {
      await h.result.current.session.openProject(target, "canvas-b");
    });
    const finalId = mode === "ABA" ? "canvas-a" : "canvas-b";
    if (mode === "ABA")
      await act(async () => {
        await h.result.current.session.openProject(project, finalId);
      });
    h.clearSelectedBlockRecords.mockClear();
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockClear();
    vi.mocked(h.bridge.getLatestAutoRunSummaryWithDiagnostics).mockClear();
    await act(async () => {
      old.resolve("canvas-a");
      await pending;
    });
    expectScope(h, target, finalId);
    expect(h.clearSelectedBlockRecords).not.toHaveBeenCalled();
    expect(h.bridge.getDesktopProjectSnapshot).not.toHaveBeenCalled();
    expect(h.bridge.getLatestAutoRunSummaryWithDiagnostics).not.toHaveBeenCalled();
  });

  it.each([
    "switch",
    "Home",
    "unmount"
  ] as const)("discards late IPC errors after %s", async (mode) => {
    const h = await harness();
    const old = deferred<string>();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(old.promise);
    let pending!: Promise<unknown>;
    act(() => {
      pending = h.result.current.session.openProject(project, "canvas-a").then(
        () => null,
        (error) => error
      );
    });
    if (mode === "switch")
      await act(async () => {
        await h.result.current.session.openProject(otherProject(), "canvas-b");
      });
    if (mode === "Home")
      h.rerender({ home: "/tmp/selection-home-b", updateSettings: h.updateSettings });
    if (mode === "unmount") h.unmount();
    h.setError.mockClear();
    let outcome: unknown;
    await act(async () => {
      old.reject(new Error("OBSOLETE-IPC"));
      outcome = await pending;
    });
    expect(outcome).toBeNull();
    expect(h.setError).not.toHaveBeenCalled();
  });

  it.each([
    "unmount",
    "Home"
  ] as const)("does not load or clear selection after an IPC completes following %s", async (mode) => {
    const h = await harness();
    const old = deferred<string>();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(old.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = h.result.current.session.openProject(project, "canvas-a");
    });
    if (mode === "unmount") h.unmount();
    else
      await act(async () => {
        h.rerender({ home: "/tmp/selection-home-b", updateSettings: h.updateSettings });
      });
    h.clearSelectedBlockRecords.mockClear();
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockClear();
    await act(async () => {
      old.resolve("canvas-a");
      await pending;
    });
    expect(h.clearSelectedBlockRecords).not.toHaveBeenCalled();
    expect(h.bridge.getDesktopProjectSnapshot).not.toHaveBeenCalled();
  });

  it("keeps a newer selection when a prior project-list refresh finishes", async () => {
    const h = await harness();
    const old = deferred<DesktopProjectSummary[]>();
    vi.mocked(h.bridge.listProjects).mockReturnValueOnce(old.promise);
    let pending!: ReturnType<typeof h.result.current.state.refreshProjects>;
    act(() => {
      pending = h.result.current.state.refreshProjects();
    });
    const target = otherProject();
    await act(async () => {
      await h.result.current.session.openProject(target, "canvas-b");
    });
    await act(async () => {
      old.resolve([project]);
      await pending;
    });
    expectScope(h, target, "canvas-b");
    expect(h.result.current.state.projectRefreshing).toBe(false);
  });

  it("does not restore a prior canvas when its summary list refresh completes", async () => {
    const h = await harness();
    const old = deferred<DesktopProjectSummary[]>();
    vi.mocked(h.bridge.listProjects).mockReturnValueOnce(old.promise);
    let pending!: Promise<DesktopProjectSummary | null>;
    act(() => {
      pending = h.result.current.state.refreshProjectSummary(project.rootPath, "canvas-main");
    });
    await act(async () => {
      await h.result.current.session.openProject(project, "canvas-b");
    });
    await act(async () => {
      old.resolve([project]);
      await pending;
    });
    expectScope(h, project, "canvas-b");
  });

  it("keeps the newer load pending when an older selection IPC completes", async () => {
    const h = await harness();
    const old = deferred<string>();
    const newerSnapshot = deferred<ReturnType<typeof projectSnapshot>>();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(old.promise);
    let pendingOld!: Promise<void>, pendingNew!: Promise<void>;
    act(() => {
      pendingOld = h.result.current.session.openProject(project, "canvas-a");
    });
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockReturnValueOnce(newerSnapshot.promise);
    act(() => {
      pendingNew = h.result.current.session.openProject(project, "canvas-b");
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      old.resolve("canvas-a");
      await pendingOld;
    });
    expect(h.result.current.state.selectedCanvasId).toBe("canvas-b");
    expect(h.result.current.state.projectLoading).toBe(true);
    const snapshot = projectSnapshot();
    await act(async () => {
      newerSnapshot.resolve(
        projectSnapshot({
          graph: snapshot.graph && {
            ...snapshot.graph,
            projectTitle: `${project.rootPath}:canvas-b`
          }
        })
      );
      await pendingNew;
    });
    expectScope(h, project, "canvas-b");
  });

  it("keeps the latest same-scope project-list refresh and discards an earlier error", async () => {
    const h = await harness();
    const old = deferred<DesktopProjectSummary[]>();
    vi.mocked(h.bridge.listProjects).mockReturnValueOnce(old.promise);
    let pending!: ReturnType<typeof h.result.current.state.refreshProjects>;
    act(() => {
      pending = h.result.current.state.refreshProjects();
    });
    vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([{ ...project, name: "New summary" }]);
    await act(async () => {
      await h.result.current.state.refreshProjects();
    });
    h.setError.mockClear();
    await act(async () => {
      old.reject(new Error("OLD-REFRESH"));
      await pending;
    });
    expect(h.result.current.state.selectedProject?.name).toBe("New summary");
    expect(h.setError).not.toHaveBeenCalled();
    expect(h.result.current.state.projectRefreshing).toBe(false);
  });

  it("does not publish refresh errors after unmount", async () => {
    const h = await harness();
    const old = deferred<DesktopProjectSummary[]>();
    vi.mocked(h.bridge.listProjects).mockReturnValueOnce(old.promise);
    let pending!: ReturnType<typeof h.result.current.state.refreshProjects>;
    act(() => {
      pending = h.result.current.state.refreshProjects();
    });
    h.unmount();
    h.setError.mockClear();
    await act(async () => {
      old.reject(new Error("UNMOUNTED-REFRESH"));
      await pending;
    });
    expect(h.setError).not.toHaveBeenCalled();
  });

  it("does not repeat initial project selection when a settings callback changes during a load", async () => {
    const h = await harness();
    const pendingSnapshot = deferred<ReturnType<typeof projectSnapshot>>();
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockReturnValueOnce(pendingSnapshot.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = h.result.current.session.openProject(project, "canvas-b");
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      h.rerender({ home: "/tmp/selection-home-a", updateSettings: vi.fn() });
    });
    expect(h.result.current.state.projectLoading).toBe(true);
    expect(h.result.current.state.selectedCanvasId).toBe("canvas-b");
    const snapshot = projectSnapshot();
    await act(async () => {
      pendingSnapshot.resolve(
        projectSnapshot({
          graph: snapshot.graph && {
            ...snapshot.graph,
            projectTitle: `${project.rootPath}:canvas-b`
          }
        })
      );
      await pending;
    });
    expectScope(h, project, "canvas-b");
  });

  it("loads the new Home's initial project instead of retaining bootstrap completion from the old Home", async () => {
    const h = await harness(true);
    const target = otherProject();
    vi.mocked(h.bridge.listProjects).mockResolvedValue([target]);
    await act(async () => {
      h.rerender({ home: "/tmp/selection-home-b", updateSettings: h.updateSettings });
    });
    expectScope(h, target, "canvas-main");
  });

  it.each(
    (["create", "duplicate", "delete", "rename", "create-project"] as const).flatMap((operation) =>
      (["success", "error"] as const).map((completion) => ({ operation, completion }))
    )
  )("does not select from a late $operation $completion mutation after switching projects", async ({
    operation,
    completion
  }) => {
    const h = await harness();
    const gate = deferred<void>();
    const canvas = project.taskCanvases[0];
    if (!canvas) throw new Error("The fixture requires a task canvas.");
    const updatedCanvas = { ...canvas, canvasId: "canvas-late" };
    const createdProject = { ...project, projectId: "P-C", rootPath: "/tmp/selection-project-c" };
    let start: () => Promise<unknown>;
    switch (operation) {
      case "create":
        vi.mocked(h.bridge.createTaskCanvas).mockImplementationOnce(async () => {
          await gate.promise;
          return updatedCanvas;
        });
        start = () => h.result.current.session.createTaskCanvas(project);
        break;
      case "duplicate":
        vi.mocked(h.bridge.duplicateTaskCanvas).mockImplementationOnce(async () => {
          await gate.promise;
          return updatedCanvas;
        });
        start = () => h.result.current.session.duplicateTaskCanvas(project, "canvas-main");
        break;
      case "delete":
        vi.mocked(h.bridge.removeTaskCanvas).mockImplementationOnce(async () => {
          await gate.promise;
          return [updatedCanvas];
        });
        start = () => h.result.current.session.deleteTaskCanvas(project, "canvas-main");
        break;
      case "rename":
        vi.mocked(h.bridge.renameTaskCanvas).mockImplementationOnce(async () => {
          await gate.promise;
          return updatedCanvas;
        });
        start = () =>
          h.result.current.session.renameTaskCanvas(project, "canvas-main", "New title", {
            isCurrent: () => true
          });
        break;
      case "create-project":
        vi.mocked(h.bridge.createProjectFromTaskCanvas).mockImplementationOnce(async () => {
          await gate.promise;
          return createdProject;
        });
        start = () => h.result.current.session.createProjectFromTaskCanvas(project, "canvas-main");
        break;
    }
    let pending!: Promise<unknown>;
    act(() => {
      pending = start().then(
        (value) => (operation === "rename" ? value : null),
        (error) => error
      );
    });
    const target = otherProject();
    await act(async () => {
      await h.result.current.session.openProject(target, "canvas-b");
    });
    h.setError.mockClear();
    vi.mocked(h.bridge.listProjects).mockClear();
    h.clearSelectedBlockRecords.mockClear();
    let outcome: unknown;
    await act(async () => {
      if (completion === "success") gate.resolve();
      else gate.reject(new Error("OBSOLETE-MUTATION"));
      outcome = await pending;
    });
    if (operation === "rename") {
      expect(outcome).toEqual({ status: "cancelled" });
    } else {
      expect(outcome).toBeNull();
    }
    expectScope(h, target, "canvas-b");
    expect(h.bridge.listProjects).not.toHaveBeenCalled();
    expect(h.clearSelectedBlockRecords).not.toHaveBeenCalled();
    expect(h.setError).not.toHaveBeenCalled();
    h.unmount();
  });

  it("reports a current IPC failure, clears loading, and permits retry", async () => {
    const h = await harness();
    vi.mocked(h.bridge.selectTaskCanvas).mockRejectedValueOnce(new Error("CURRENT-IPC"));
    let failed: unknown;
    await act(async () => {
      failed = await h.result.current.session
        .openProject(project, "canvas-b")
        .catch((error) => error);
    });
    expect(failed).toBeInstanceOf(Error);
    expect(h.result.current.state.projectLoading).toBe(false);
    await act(async () => {
      await h.result.current.session.openProject(project, "canvas-b");
    });
    expectScope(h, project, "canvas-b");
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue("canvas-b");
    vi.mocked(h.bridge.selectTaskCanvas).mockClear();
    await act(async () => {
      await h.result.current.session.reloadCurrentCanvas();
    });
    expectScope(h, project, "canvas-b");
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
  });
});

describe("read-only current canvas reload", () => {
  it("loads the persisted canvas and keeps the selected graph and watch aligned without writing", async () => {
    const h = await harness();
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue("default");
    vi.mocked(h.bridge.selectTaskCanvas).mockClear();
    await act(async () => h.result.current.session.reloadCurrentCanvas());
    expectScope(h, project, "default");
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectRoot: project.rootPath, canvasId: "default" })
    );
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it.each([
    "B",
    "A-B-A",
    "navigation"
  ] as const)("ignores stale activity reads and errors after %s", async (route) => {
    const h = await harness();
    const read = deferred<string>();
    void read.promise.catch(() => undefined);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockReturnValueOnce(read.promise);
    const reload = h.result.current.session.reloadCurrentCanvas();
    await act(async () => {
      if (route === "navigation") h.result.current.state.beginProjectNavigation();
      else {
        await h.result.current.session.openProject(otherProject(), "canvas-b");
        if (route === "A-B-A") await h.result.current.session.openProject(project, "canvas-main");
      }
    });
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockClear();
    vi.mocked(h.bridge.selectTaskCanvas).mockClear();
    await act(async () => {
      if (route === "A-B-A") read.resolve("default");
      else read.reject(new Error("retired current-canvas read"));
      await reload;
    });
    expectScope(
      h,
      route === "B" ? otherProject() : project,
      route === "B" ? "canvas-b" : "canvas-main"
    );
    expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledWith(
      project.rootPath,
      projectInstanceIdentity(project)
    );
    expect(h.bridge.getDesktopProjectSnapshot).not.toHaveBeenCalled();
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it("waits for an explicit write before refreshing the selected loading canvas", async () => {
    const h = await harness();
    const write = deferred<string>();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue("canvas-b");
    let explicit!: Promise<void>;
    act(() => {
      explicit = h.result.current.session.openProject(project, "canvas-b");
    });
    const reload = h.result.current.session.reloadCurrentCanvas();
    expect(h.bridge.getActiveTaskCanvasId).not.toHaveBeenCalled();
    await act(async () => {
      write.resolve("canvas-b");
      await Promise.all([explicit, reload]);
    });
    expectScope(h, project, "canvas-b");
    expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      projectInstanceIdentity(project)
    );
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      "canvas-b",
      projectInstanceIdentity(project)
    );
  });

  it("does not start a retired event callback after returning to the same project and canvas", async () => {
    const h = await harness();
    const previous = h.result.current.session.reloadCurrentCanvas;
    await act(async () => h.result.current.session.openProject(otherProject(), "canvas-b"));
    await act(async () => h.result.current.session.openProject(project, "canvas-main"));
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue("default");
    await act(async () => previous());
    expectScope(h, project, "canvas-main");
    expect(h.bridge.getActiveTaskCanvasId).not.toHaveBeenCalled();
  });

  it.each([
    "activity",
    "activity error",
    "snapshot"
  ] as const)("reconciles a commit during the automatic %s without publishing a stale result", async (stage) => {
    const h = await harness();
    const mutation = deferred<Awaited<ReturnType<DesktopBridgeApi["undoPlanGraphCommand"]>>>();
    const overview = deferred<DesktopProjectSummary>();
    const active = deferred<string>();
    const fresh = deferred<string>();
    const snapshot = deferred<ReturnType<typeof projectSnapshot>>();
    vi.mocked(h.bridge.undoPlanGraphCommand).mockReturnValueOnce(mutation.promise);
    vi.mocked(h.bridge.getProjectOverview).mockReturnValueOnce(overview.promise);
    vi.mocked(h.bridge.getActiveTaskCanvasId)
      .mockReturnValueOnce(stage === "snapshot" ? Promise.resolve("canvas-main") : active.promise)
      .mockReturnValueOnce(fresh.promise);
    if (stage === "snapshot") {
      vi.mocked(h.bridge.getDesktopProjectSnapshot)
        .mockClear()
        .mockReturnValueOnce(snapshot.promise);
    }
    const undo = h.result.current.local.handleUndoGraph();
    const reload = h.result.current.session.reloadCurrentCanvas();
    if (stage === "snapshot")
      await waitFor(() => expect(h.bridge.getDesktopProjectSnapshot).toHaveBeenCalledOnce());
    mutation.resolve({
      ok: stage !== "activity error",
      committed: { graphVersion: "persisted" },
      affectedTasks: [],
      diagnostics: []
    });
    await waitFor(() => expect(h.bridge.getProjectOverview).toHaveBeenCalledOnce());
    if (stage === "snapshot") snapshot.resolve(projectSnapshot({ graph: null }));
    else if (stage === "activity error") active.reject(new Error("retired read"));
    else active.resolve("canvas-main");
    await waitFor(() => expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledTimes(2));
    expect(h.result.current.state.graph?.projectTitle).toBe(`${project.rootPath}:canvas-main`);
    await act(async () => {
      fresh.resolve("default");
      await reload;
    });
    expectScope(h, project, "default");
    await act(async () => {
      overview.resolve(project);
      await undo;
    });
    expectScope(h, project, "default");
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
    expect(h.setError).not.toHaveBeenCalledWith("retired read");
  });

  it.each([
    "snapshot",
    "package",
    "snapshot error"
  ] as const)("keeps the established graph and watcher when a redo retires an automatic cross-canvas %s", async (stage) => {
    const h = await harness();
    const commit = deferred<Awaited<ReturnType<DesktopBridgeApi["redoPlanGraphCommand"]>>>();
    const overview = deferred<DesktopProjectSummary>();
    const freshCanvas = deferred<string>();
    const suspended = deferred<void>();
    const readSnapshot = vi.mocked(h.bridge.getDesktopProjectSnapshot);
    const originalSnapshot = readSnapshot.getMockImplementation()!;
    vi.mocked(h.bridge.redoPlanGraphCommand).mockReturnValueOnce(commit.promise);
    vi.mocked(h.bridge.getProjectOverview).mockReturnValueOnce(overview.promise);
    vi.mocked(h.bridge.getActiveTaskCanvasId)
      .mockResolvedValueOnce("default")
      .mockReturnValueOnce(freshCanvas.promise);
    if (stage === "package") {
      const refresh = vi.mocked(h.bridge.refreshPackageFileChanges);
      const original = refresh.getMockImplementation()!;
      refresh.mockImplementationOnce(async (...args) => {
        await suspended.promise;
        return original(...args);
      });
    } else {
      readSnapshot.mockImplementationOnce(async (...args) => {
        await suspended.promise;
        return originalSnapshot(...args);
      });
    }
    const established = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall?.[0];
    expect(established?.canvasId).toBe("canvas-main");
    vi.mocked(h.bridge.watchPackageFiles).mockClear();
    vi.mocked(h.bridge.unwatchPackageFiles).mockClear();
    const redo = h.result.current.local.handleRedoGraph();
    const reload = h.result.current.session.reloadCurrentCanvas();
    await waitFor(() =>
      stage === "package"
        ? expect(h.bridge.refreshPackageFileChanges).toHaveBeenCalledWith(
            expect.objectContaining({ canvasId: "default" })
          )
        : expect(readSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({ canvasId: "default" }),
            projectInstanceIdentity(project)
          )
    );
    await act(async () => {
      commit.resolve({
        ok: true,
        committed: { graphVersion: "redo" },
        affectedTasks: [],
        diagnostics: []
      });
    });
    if (stage === "snapshot error") suspended.reject(new Error("obsolete snapshot"));
    else suspended.resolve();
    await waitFor(() => expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledTimes(2));
    expectScope(h, project, "canvas-main");
    expect(h.bridge.watchPackageFiles).not.toHaveBeenCalled();
    expect(h.bridge.unwatchPackageFiles).not.toHaveBeenCalledWith(established);
    expect(h.setError).not.toHaveBeenCalledWith("obsolete snapshot");
    await act(async () => {
      freshCanvas.resolve("canvas-main");
      overview.resolve({ ...project, activeCanvasId: "canvas-main" });
      await Promise.all([redo, reload]);
    });
    expectScope(h, project, "canvas-main");
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it.each([
    "IPC",
    "graph diagnostic"
  ] as const)("keeps the current graph and subscription when a replacement snapshot fails with %s", async (failure) => {
    const h = await harness();
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue("default");
    if (failure === "IPC") {
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockRejectedValueOnce(
        new Error("snapshot unavailable")
      );
    } else {
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
        projectSnapshot({
          graph: null,
          errors: ["snapshot unavailable"],
          diagnostics: [
            { code: "desktop_snapshot_part_failed", path: "graph", message: "snapshot unavailable" }
          ]
        })
      );
    }
    vi.mocked(h.bridge.unwatchPackageFiles).mockClear();
    await act(async () => {
      await expect(h.result.current.session.reloadCurrentCanvas()).rejects.toThrow(
        "snapshot unavailable"
      );
    });
    expectScope(h, project, "canvas-main");
    expect(h.bridge.unwatchPackageFiles).not.toHaveBeenCalled();
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ canvasId: "canvas-main" })
    );
  });

  it("releases the previous graph and watcher when the project no longer has an active canvas", async () => {
    const h = await harness();
    await act(async () => {
      await h.result.current.state.refreshProjectSummary(project.rootPath);
    });
    expect(
      h.result.current.state.projects.find((item) => item.rootPath === project.rootPath)
        ?.taskCanvases
    ).toHaveLength(1);
    const watch = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall?.[0];
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue(null);
    vi.mocked(h.bridge.watchPackageFiles).mockClear();
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockClear();
    vi.mocked(h.bridge.getLatestAutoRunSummaryWithDiagnostics).mockClear();
    vi.mocked(h.bridge.refreshPackageFileChanges).mockClear();
    await act(async () => h.result.current.session.reloadCurrentCanvas());
    await act(async () => {
      await h.result.current.session.reloadCurrentCanvas();
      await h.result.current.state.refreshRuntimeState();
      await h.result.current.state.refreshProjectDerivedState();
    });
    expect(h.bridge.getDesktopProjectSnapshot).not.toHaveBeenCalled();
    expect(h.bridge.getLatestAutoRunSummaryWithDiagnostics).not.toHaveBeenCalled();
    expect(h.bridge.refreshPackageFileChanges).not.toHaveBeenCalled();
    expect(h.bridge.getDesktopRuntimeRefresh).not.toHaveBeenCalled();
    expect(h.bridge.watchPackageFiles).not.toHaveBeenCalled();
    expect(h.result.current.state.selectedCanvasId).toBeNull();
    expect(h.result.current.state.selectedProject?.taskCanvases).toEqual([]);
    expect(
      h.result.current.state.projects.find((item) => item.rootPath === project.rootPath)
        ?.taskCanvases
    ).toEqual([]);
    expect(h.result.current.state.graph).toBeNull();
    expect(h.bridge.unwatchPackageFiles).toHaveBeenCalledWith(watch);
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it.each([
    "current",
    "switch",
    "rejection",
    "stale rejection"
  ] as const)("preserves the established canvas on a %s preparation failure", async (mode) => {
    const h = await harness();
    const established = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall?.[0];
    const sync = deferred<Awaited<ReturnType<DesktopBridgeApi["refreshPackageFileChanges"]>>>();
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValueOnce("default");
    vi.mocked(h.bridge.refreshPackageFileChanges).mockReturnValueOnce(sync.promise);
    const reload = h.result.current.session.reloadCurrentCanvas();
    await waitFor(() =>
      expect(h.bridge.refreshPackageFileChanges).toHaveBeenCalledWith(
        expect.objectContaining({ canvasId: "default" })
      )
    );
    const stale = mode === "switch" || mode === "stale rejection";
    if (stale)
      await act(async () => h.result.current.session.openProject(otherProject(), "canvas-b"));
    const outcome = reload.then(
      () => null,
      (error) => error
    );
    await act(async () => {
      if (mode.includes("rejection")) sync.reject(new Error("file sync rejected"));
      else
        sync.resolve({
          ...successfulFileSync,
          ok: false,
          diagnostics: [
            { code: "package_change_detection_failed", message: "package unreadable" },
            { code: "plangraph_index_refresh_failed", message: "index refresh failed" }
          ]
        });
      if (stale) expect(await outcome).toBeNull();
      else
        expect(await outcome).toEqual(
          new Error(
            mode === "current" ? "package unreadable\nindex refresh failed" : "file sync rejected"
          )
        );
    });
    expectScope(h, stale ? otherProject() : project, stale ? "canvas-b" : "canvas-main");
    expect(h.bridge.watchPackageFiles).not.toHaveBeenCalledWith(
      expect.objectContaining({ canvasId: "default" })
    );
    if (!stale) expect(h.bridge.unwatchPackageFiles).not.toHaveBeenCalledWith(established);
  });

  it("preserves the selected graph and registration if its automatic snapshot has a graph diagnostic", async () => {
    const h = await harness();
    const watch = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall?.[0];
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
      projectSnapshot({
        graph: null,
        errors: ["bad current manifest"],
        diagnostics: [
          { code: "desktop_snapshot_part_failed", path: "graph", message: "bad current manifest" }
        ]
      })
    );
    await act(async () => {
      await expect(h.result.current.session.reloadCurrentCanvas()).rejects.toThrow(
        "bad current manifest"
      );
    });
    expectScope(h, project, "canvas-main");
    expect(h.bridge.unwatchPackageFiles).not.toHaveBeenCalledWith(watch);
  });

  it.each([
    "settle before repair",
    "repair before settle",
    "history sync failure"
  ] as const)("keeps a usable graph and file registration across both consumers of a committed undo: %s", async (order) => {
    const h = await harness();
    const oldWatch = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall?.[0];
    const restored = { ...project, activeCanvasId: "default" };
    const overview = deferred<DesktopProjectSummary>();
    vi.mocked(h.bridge.undoPlanGraphCommand).mockResolvedValue({
      ok: true,
      affectedTasks: [],
      diagnostics: []
    });
    vi.mocked(h.bridge.getProjectOverview).mockReturnValueOnce(overview.promise);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue("default");
    const receipt = h.result.current.local.handleUndoGraph();
    await waitFor(() => expect(h.bridge.getProjectOverview).toHaveBeenCalledOnce());
    const failed = {
      ...successfulFileSync,
      ok: false,
      diagnostics: [{ code: "package_change_detection_failed", message: "target sync failed" }]
    };
    vi.mocked(h.bridge.refreshPackageFileChanges).mockResolvedValueOnce(failed);
    await act(async () => {
      await expect(h.result.current.session.reloadCurrentCanvas()).rejects.toThrow(
        "target sync failed"
      );
    });
    expectScope(h, project, "canvas-main");
    if (order === "repair before settle") {
      await act(async () => h.result.current.session.reloadCurrentCanvas());
    } else if (order === "history sync failure") {
      vi.mocked(h.bridge.refreshPackageFileChanges).mockResolvedValueOnce(failed);
    } else {
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
        projectSnapshot({
          graph: null,
          errors: ["target graph failed"],
          diagnostics: [
            { code: "desktop_snapshot_part_failed", path: "graph", message: "target graph failed" }
          ]
        })
      );
    }
    await act(async () => {
      overview.resolve(restored);
      await receipt;
    });
    if (order !== "repair before settle") {
      expectScope(h, project, "canvas-main");
      expect(h.bridge.unwatchPackageFiles).not.toHaveBeenCalledWith(oldWatch);
      expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(oldWatch);
      expect(h.setError).toHaveBeenLastCalledWith(
        order === "history sync failure" ? "target sync failed" : "target graph failed"
      );
      await act(async () => h.result.current.session.reloadCurrentCanvas());
    }
    expectScope(h, project, "default");
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ canvasId: "default" })
    );
    vi.mocked(h.bridge.redoPlanGraphCommand).mockResolvedValue({
      ok: true,
      affectedTasks: [],
      diagnostics: []
    });
    vi.mocked(h.bridge.getProjectOverview).mockResolvedValue(project);
    await act(async () => h.result.current.local.handleRedoGraph());
    expectScope(h, project, "canvas-main");
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ canvasId: "canvas-main" })
    );
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it("delivers a current disk failure without clearing the graph or taking its watch", async () => {
    const h = await harness();
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockRejectedValueOnce(
      new Error("active canvas failed")
    );
    vi.mocked(h.bridge.watchPackageFiles).mockClear();
    await act(async () => {
      await expect(h.result.current.session.reloadCurrentCanvas()).rejects.toThrow(
        "active canvas failed"
      );
    });
    expectScope(h, project, "canvas-main");
    expect(h.bridge.watchPackageFiles).not.toHaveBeenCalled();
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
  });
});

describe("current mutation selection continuation", () => {
  it.each([
    "create",
    "duplicate",
    "delete"
  ] as const)("keeps current %s mutation loading its returned canvas", async (operation) => {
    const h = await harness();
    const base = project.taskCanvases[0];
    if (!base) throw new Error("fixture needs canvas");
    const newCanvas = { ...base, canvasId: "canvas-new" };
    const updated = { ...project, taskCanvases: [newCanvas] };
    vi.mocked(h.bridge.listProjects).mockResolvedValue([updated]);
    vi.mocked(h.bridge.createTaskCanvas).mockResolvedValue(newCanvas);
    vi.mocked(h.bridge.duplicateTaskCanvas).mockResolvedValue(newCanvas);
    vi.mocked(h.bridge.removeTaskCanvas).mockResolvedValue([newCanvas]);
    vi.mocked(h.bridge.selectTaskCanvas).mockClear();
    await act(async () => {
      if (operation === "create") await h.result.current.session.createTaskCanvas(project);
      if (operation === "duplicate")
        await h.result.current.session.duplicateTaskCanvas(project, "canvas-main");
      if (operation === "delete")
        await h.result.current.session.deleteTaskCanvas(project, "canvas-main");
    });
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledWith(
      project.rootPath,
      "canvas-new",
      projectInstanceIdentity(project)
    );
    expectScope(h, project, "canvas-new");
    h.unmount();
  });
});
