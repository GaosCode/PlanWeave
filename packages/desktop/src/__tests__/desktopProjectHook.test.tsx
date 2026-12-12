/* @vitest-environment jsdom */
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";

import { act, renderHook, waitFor } from "@testing-library/react";
import type {
  DesktopAgentDetection,
  DesktopProjectSnapshot,
  DesktopProjectSummary,
  ExecutionHost
} from "@planweave-ai/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopBridgeMock } from "./desktopBridgeMock";
import {
  expectScope,
  harness as canvasSelectionHarness,
  otherProject
} from "./helpers/desktopCanvasSelectionHarness";
import { deferred, project, projectSnapshot } from "./helpers/desktopProjectFixtures";
import { graph } from "./helpers/graphFixtures";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";
import { useVisibleGraphTasks } from "../renderer/hooks/useVisibleGraphTasks";
import { buildExecutorOptionViews } from "../renderer/executors/executorOptionViewModel";
import { createTranslator } from "../renderer/i18n";

afterEach(cleanupRendererTestEnvironment);

const selected = "canvas-second";
const currentCanvas = project.taskCanvases[0]!;
const twoCanvases: DesktopProjectSummary = {
  ...project,
  taskCanvases: [...project.taskCanvases, { ...currentCanvas, canvasId: selected }]
};

describe("refreshing the project catalog during a canvas selection", () => {
  it.each([
    "before the write",
    "while the snapshot is pending",
    "after the snapshot",
    "with the graph already ready"
  ] as const)("keeps the chosen canvas when the list returns %s", async (timing) => {
    const h = await canvasSelectionHarness();
    const write = deferred<string>();
    const snapshot = deferred<DesktopProjectSnapshot>();
    const catalog = deferred<DesktopProjectSummary[]>();
    const list = vi.mocked(h.bridge.listProjects).mockReturnValueOnce(catalog.promise);
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
    const snapshots = vi.mocked(h.bridge.getDesktopProjectSnapshot);
    snapshots
      .mockClear()
      .mockImplementation((ref) =>
        ref.canvasId === selected ? snapshot.promise : Promise.resolve(projectSnapshot())
      );
    vi.mocked(h.bridge.watchPackageFiles).mockClear();

    let selection!: Promise<void>;
    act(() => {
      selection = h.result.current.local.openLocalProject(twoCanvases, selected);
    });
    let refresh!: Promise<boolean>;
    const startRefresh = () => {
      act(() => {
        refresh = h.result.current.state.refreshProjects();
      });
      expect(list).toHaveBeenCalledTimes(2);
    };
    const resolveList = async () => {
      await act(async () => {
        catalog.resolve([{ ...twoCanvases, name: "Refreshed project" }]);
        expect(await refresh).toBe(true);
      });
      expect(h.result.current.state.selectedProject?.name).toBe("Refreshed project");
      expect(h.result.current.state.selectedCanvasId).toBe(selected);
    };

    if (timing !== "with the graph already ready") startRefresh();
    if (timing === "before the write") await resolveList();
    await act(async () => write.resolve(selected));
    await waitFor(() => expect(snapshots).toHaveBeenCalled());
    if (timing === "while the snapshot is pending") await resolveList();
    await act(async () => {
      snapshot.resolve(
        projectSnapshot({ graph: { ...graph, projectTitle: `${project.rootPath}:${selected}` } })
      );
      await selection;
    });
    if (timing === "with the graph already ready") startRefresh();
    if (timing === "after the snapshot" || timing === "with the graph already ready")
      await resolveList();

    expectScope(h, project, selected);
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      selected,
      projectInstanceIdentity(project)
    );
    expect(h.bridge.getActiveTaskCanvasId).not.toHaveBeenCalled();
    expect(snapshots).toHaveBeenCalledExactlyOnceWith(
      {
        projectRoot: project.rootPath,
        canvasId: selected
      },
      projectInstanceIdentity(project)
    );
    expect(h.bridge.watchPackageFiles).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ canvasId: selected })
    );
  });

  it("recovers an unloaded selection from the persisted canvas without another write", async () => {
    const h = await canvasSelectionHarness();
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockRejectedValueOnce(new Error("unreadable"));
    await act(async () => h.result.current.local.openLocalProject(twoCanvases, selected));
    expect(h.result.current.state.selectedCanvasId).toBe(selected);
    expect(h.result.current.state.graph).toBeNull();
    expect(h.result.current.state.projectLoading).toBe(false);

    vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([twoCanvases]);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValueOnce(selected);
    await act(async () => expect(await h.result.current.state.refreshProjects()).toBe(true));

    expect(h.result.current.state.selectedCanvasId).toBe(selected);
    expect(h.result.current.state.graph?.projectTitle).toBe(`${project.rootPath}:${selected}`);
    expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      projectInstanceIdentity(project)
    );
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      selected,
      projectInstanceIdentity(project)
    );
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ canvasId: selected })
    );
  });

  it("leaves an admitted explicit catalog selection loading through a later ordinary refresh", async () => {
    const h = await canvasSelectionHarness();
    const snapshot = deferred<DesktopProjectSnapshot>();
    const renamed = { ...twoCanvases, name: "Updated in the later catalog" };
    vi.mocked(h.bridge.listProjects)
      .mockResolvedValueOnce([twoCanvases])
      .mockResolvedValueOnce([renamed]);
    const snapshots = vi.mocked(h.bridge.getDesktopProjectSnapshot);
    snapshots.mockClear().mockReturnValueOnce(snapshot.promise);
    let explicit!: Promise<boolean>;
    act(() => {
      explicit = h.result.current.state.refreshProjects({
        selectProjectId: twoCanvases.projectId,
        selectCanvasId: selected
      });
    });
    await waitFor(() => expect(snapshots).toHaveBeenCalled());
    await act(async () => expect(await h.result.current.state.refreshProjects()).toBe(true));
    await act(async () => {
      snapshot.resolve(
        projectSnapshot({ graph: { ...graph, projectTitle: `${project.rootPath}:${selected}` } })
      );
      expect(await explicit).toBe(true);
    });

    expect(h.result.current.state.selectedProject?.name).toBe(renamed.name);
    expect(h.result.current.state.selectedCanvasId).toBe(selected);
    expect(h.result.current.state.graph?.projectTitle).toBe(`${project.rootPath}:${selected}`);
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ canvasId: selected })
    );
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
    expect(snapshots).toHaveBeenCalledTimes(1);
  });

  it("waits for a removed target's write attempt and reads the persisted replacement", async () => {
    const h = await canvasSelectionHarness();
    const write = deferred<string>();
    const replacement = "canvas-third";
    const remaining = {
      ...project,
      taskCanvases: [...project.taskCanvases, { ...currentCanvas, canvasId: replacement }]
    };
    vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([remaining]);
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValueOnce(replacement);
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockClear();
    let selection!: Promise<unknown>;
    let refresh!: Promise<boolean>;
    await act(async () => {
      selection = h.result.current.session
        .openProject(twoCanvases, selected)
        .catch((error) => error);
      refresh = h.result.current.state.refreshProjects();
    });
    expect(h.result.current.state.selectedCanvasId).toBe(selected);
    expect(h.bridge.getActiveTaskCanvasId).not.toHaveBeenCalled();
    expect(h.bridge.getDesktopProjectSnapshot).not.toHaveBeenCalled();

    await act(async () => {
      write.reject(new Error("canvas removed before selection was written"));
      expect(await selection).toBeInstanceOf(Error);
      expect(await refresh).toBe(true);
    });
    expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      projectInstanceIdentity(project)
    );
    expect(h.result.current.state.selectedCanvasId).toBe(replacement);
    expect(h.result.current.state.selectedProject?.activeCanvasId).toBe(replacement);
    expect(h.result.current.state.graph?.projectTitle).toBe(`${project.rootPath}:${replacement}`);
    expect(h.bridge.getDesktopProjectSnapshot).toHaveBeenCalledExactlyOnceWith(
      {
        projectRoot: project.rootPath,
        canvasId: replacement
      },
      projectInstanceIdentity(project)
    );
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ canvasId: replacement })
    );
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      selected,
      projectInstanceIdentity(project)
    );
  });
});

describe("project catalog ownership during a newer navigation", () => {
  it.each([
    "missing project",
    "empty catalog",
    "explicit destination",
    "catalog rejection",
    "compatible catalog",
    "newer navigation rejection"
  ] as const)("reconciles a delayed %s without taking over the newer project intent", async (catalogResult) => {
    const h = await canvasSelectionHarness();
    const bravo = otherProject();
    const atlas = {
      ...bravo,
      projectId: "P-ATLAS",
      rootPath: "/tmp/atlas",
      workspaceRoot: "/tmp/atlas"
    };
    const list = vi.mocked(h.bridge.listProjects);
    list.mockResolvedValueOnce([project, bravo, atlas]);
    await act(async () => h.result.current.state.refreshProjects());
    const catalog = deferred<DesktopProjectSummary[]>();
    const active = deferred<string>();
    list.mockReturnValueOnce(catalog.promise);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockReturnValueOnce(active.promise);
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockClear();
    h.setError.mockClear();
    const onOpened = vi.fn();
    let refresh!: Promise<boolean>;
    let navigation!: Promise<void>;
    act(() => {
      refresh = h.result.current.state.refreshProjects(
        catalogResult === "explicit destination" ? { selectProjectId: atlas.projectId } : undefined
      );
      navigation = h.result.current.local.openLocalProject(bravo, undefined, { onOpened });
    });
    expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(
      bravo.rootPath,
      projectInstanceIdentity(bravo)
    );

    const compatible = { ...project, name: "Updated current project" };
    await act(async () => {
      if (catalogResult === "catalog rejection") catalog.reject(new Error("obsolete directory"));
      else if (catalogResult === "empty catalog") catalog.resolve([]);
      else if (catalogResult === "explicit destination" || catalogResult === "compatible catalog")
        catalog.resolve([compatible, bravo, atlas]);
      else catalog.resolve([atlas, bravo]);
      await refresh;
    });
    expectScope(h, project, "canvas-main");
    expect(
      h.result.current.state.projects.some((item) => item.projectId === project.projectId)
    ).toBe(true);
    expect(h.bridge.getDesktopProjectSnapshot).not.toHaveBeenCalled();
    expect(h.setError).not.toHaveBeenCalledWith("obsolete directory");
    expect(onOpened).not.toHaveBeenCalled();
    if (catalogResult === "compatible catalog")
      expect(h.result.current.state.selectedProject?.name).toBe(compatible.name);

    await act(async () => {
      if (catalogResult === "newer navigation rejection")
        active.reject(new Error("Bravo read failed"));
      else active.resolve("canvas-main");
      await navigation;
    });
    if (catalogResult === "newer navigation rejection") {
      expectScope(h, project, "canvas-main");
      expect(h.setError).toHaveBeenLastCalledWith("Bravo read failed");
      expect(onOpened).not.toHaveBeenCalled();
    } else {
      expectScope(h, bravo, "canvas-main");
      expect(onOpened).toHaveBeenCalledOnce();
    }
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectRoot:
          catalogResult === "newer navigation rejection" ? project.rootPath : bravo.rootPath,
        canvasId: "canvas-main"
      })
    );
  });

  it("finishes a previously admitted catalog selection when a later project read fails", async () => {
    const h = await canvasSelectionHarness();
    const bravo = otherProject();
    const snapshot = deferred<DesktopProjectSnapshot>();
    vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([twoCanvases, bravo]);
    const snapshots = vi.mocked(h.bridge.getDesktopProjectSnapshot);
    snapshots.mockClear().mockReturnValueOnce(snapshot.promise);
    let refresh!: Promise<boolean>;
    act(() => {
      refresh = h.result.current.state.refreshProjects({
        selectProjectId: project.projectId,
        selectCanvasId: selected
      });
    });
    await waitFor(() => expect(snapshots).toHaveBeenCalled());
    const failure = new Error("newer Bravo read failed");
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockRejectedValueOnce(failure);
    await act(async () => h.result.current.local.openLocalProject(bravo));
    expect(h.setError).toHaveBeenLastCalledWith(failure.message);

    await act(async () => {
      snapshot.resolve(
        projectSnapshot({ graph: { ...graph, projectTitle: `${project.rootPath}:${selected}` } })
      );
      expect(await refresh).toBe(true);
    });
    expect(h.result.current.state.selectedCanvasId).toBe(selected);
    expect(h.result.current.state.graph?.projectTitle).toBe(`${project.rootPath}:${selected}`);
    expect(h.setError).toHaveBeenLastCalledWith(failure.message);
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectRoot: project.rootPath, canvasId: selected })
    );
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it.each([
    "pending write",
    "active ID read"
  ] as const)("keeps the newer project intent when catalog recovery is in its %s", async (phase) => {
    const h = await canvasSelectionHarness();
    const bravo = otherProject();
    const write = deferred<string>();
    const read = deferred<string>();
    const bravoRead = deferred<string>();
    const active = vi
      .mocked(h.bridge.getActiveTaskCanvasId)
      .mockImplementation((root) => (root === project.rootPath ? read.promise : bravoRead.promise));
    const list = vi.mocked(h.bridge.listProjects);
    list.mockResolvedValueOnce([twoCanvases, bravo]);
    await act(async () => h.result.current.state.refreshProjects());
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
    let selecting!: Promise<void>;
    act(() => {
      selecting = h.result.current.local.openLocalProject(twoCanvases, selected);
    });
    if (phase === "active ID read") {
      await act(async () => {
        write.resolve(selected);
        await selecting;
      });
    }
    list.mockResolvedValueOnce([project, bravo]);
    let refresh!: Promise<boolean>;
    await act(async () => {
      refresh = h.result.current.state.refreshProjects();
    });
    if (phase === "active ID read")
      expect(active).toHaveBeenCalledExactlyOnceWith(
        project.rootPath,
        projectInstanceIdentity(project)
      );
    else expect(active).not.toHaveBeenCalled();
    let navigation!: Promise<void>;
    act(() => {
      navigation = h.result.current.local.openLocalProject(bravo);
    });
    await act(async () => {
      write.resolve(selected);
      read.resolve("canvas-main");
      await Promise.all([selecting, refresh]);
    });
    expectScope(h, project, selected);
    expect(h.result.current.state.projects[0]?.taskCanvases.map((item) => item.canvasId)).toContain(
      selected
    );
    expect(active.mock.calls.map(([root]) => root)).toEqual(
      phase === "active ID read" ? [project.rootPath, bravo.rootPath] : [bravo.rootPath]
    );
    await act(async () => {
      bravoRead.resolve("canvas-main");
      await navigation;
    });
    expectScope(h, bravo, "canvas-main");
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      selected,
      projectInstanceIdentity(project)
    );
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectRoot: bravo.rootPath, canvasId: "canvas-main" })
    );
  });
});

describe("error ownership for an older project catalog refresh", () => {
  it.each([
    ["ready", true],
    ["ready", false],
    ["empty", true],
    ["empty", false],
    ["canvas load", true],
    ["canvas load", false]
  ] as const)("clears only the captured error for %s (new error: %s)", async (scope, newerError) => {
    const h = await canvasSelectionHarness();
    const list = deferred<DesktopProjectSummary[]>();
    const snapshot = deferred<DesktopProjectSnapshot>();
    const newCanvas = scope === "canvas load";
    vi.mocked(h.bridge.listProjects).mockReturnValueOnce(list.promise);
    if (newCanvas)
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockReturnValueOnce(snapshot.promise);
    let refresh!: Promise<boolean>;
    act(() => {
      h.result.current.reportError("Original error");
      refresh = h.result.current.state.refreshProjects(
        newCanvas ? { selectProjectId: project.projectId, selectCanvasId: selected } : undefined
      );
      if (newerError) h.result.current.reportError("Newer error");
    });
    await act(async () => list.resolve(scope === "empty" ? [] : [twoCanvases]));
    if (newCanvas) {
      expect(h.result.current.state.projectLoading).toBe(true);
      expect(h.result.current.error).toBe(newerError ? "Newer error" : "Original error");
    }
    await act(async () => {
      if (newCanvas) snapshot.resolve(projectSnapshot());
      expect(await refresh).toBe(true);
    });
    expect(h.result.current.error).toBe(newerError ? "Newer error" : null);
    expect(h.result.current.state.selectedCanvasId).toBe(
      scope === "empty" ? null : newCanvas ? selected : "canvas-main"
    );
  });

  it.each([
    "before",
    "after"
  ] as const)("preserves Bravo's real read error returning %s the old list", async (order) => {
    const h = await canvasSelectionHarness();
    const bravo = otherProject();
    const list = deferred<DesktopProjectSummary[]>();
    const reader = deferred<string>();
    vi.mocked(h.bridge.listProjects).mockReturnValueOnce(list.promise);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockReturnValueOnce(reader.promise);
    let refresh!: Promise<boolean>;
    let navigate!: Promise<void>;
    act(() => {
      refresh = h.result.current.state.refreshProjects();
      navigate = h.result.current.local.openLocalProject(bravo);
    });
    const fail = async () => {
      await act(async () => {
        reader.reject(new Error("Bravo could not open"));
        await navigate;
      });
      expect(h.result.current.error).toBe("Bravo could not open");
    };
    if (order === "before") await fail();
    await act(async () => {
      list.resolve([project, bravo]);
      expect(await refresh).toBe(true);
    });
    if (order === "after") await fail();
    expect(h.result.current.error).toBe("Bravo could not open");
    expectScope(h, project, "canvas-main");
  });

  it("keeps the actual failure reported by the new canvas loader", async () => {
    const h = await canvasSelectionHarness();
    vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([twoCanvases]);
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockRejectedValueOnce(
      new Error("Snapshot failed")
    );
    await act(async () => {
      h.result.current.reportError("Original error");
      await h.result.current.state.refreshProjects({
        selectProjectId: project.projectId,
        selectCanvasId: selected
      });
    });
    expect(h.result.current.error).toBe("Snapshot failed");
    expect(h.result.current.state.projectLoading).toBe(false);
  });
});

describe("opening a project's map while its canvas choices are settling", () => {
  const finalCanvas = "canvas-second";
  const earlierCanvas = "canvas-earlier";

  it.each([
    "earlier",
    "later",
    "earlier rejection"
  ] as const)("waits for both canvas writes when the %s reply returns first", async (firstReply) => {
    const h = await canvasSelectionHarness();
    const earlier = deferred<string>();
    const later = deferred<string>();
    const onOpened = vi.fn();
    let active = "canvas-main";
    const read = vi.mocked(h.bridge.getActiveTaskCanvasId).mockImplementation(async () => active);
    vi.mocked(h.bridge.selectTaskCanvas)
      .mockReturnValueOnce(earlier.promise)
      .mockReturnValueOnce(later.promise);
    let first!: Promise<void>;
    let second!: Promise<void>;
    let map!: Promise<void>;
    act(() => {
      first = h.result.current.local.openLocalProject(project, earlierCanvas);
      second = h.result.current.local.openLocalProject(project, finalCanvas);
      map = h.result.current.local.openLocalProject(project, undefined, { onOpened });
    });
    expect(read).not.toHaveBeenCalled();
    await act(async () => {
      if (firstReply === "earlier") earlier.resolve(earlierCanvas);
      if (firstReply === "later") later.resolve(finalCanvas);
      if (firstReply === "earlier rejection") earlier.reject(new Error("earlier write failed"));
    });
    expect(read).not.toHaveBeenCalled();
    expect(onOpened).not.toHaveBeenCalled();
    await act(async () => {
      active = finalCanvas;
      if (firstReply === "later") earlier.resolve(earlierCanvas);
      else later.resolve(finalCanvas);
      await Promise.all([first, second, map]);
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      projectInstanceIdentity(project)
    );
    expectScope(h, project, finalCanvas);
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ canvasId: finalCanvas })
    );
    expect(onOpened).toHaveBeenCalledOnce();
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledTimes(2);
  });

  it("waits for a rejected write and opens the still persisted canvas", async () => {
    const h = await canvasSelectionHarness();
    const write = deferred<string>();
    const onOpened = vi.fn();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
    let started!: Promise<void>;
    let map!: Promise<void>;
    act(() => {
      started = h.result.current.local.openLocalProject(project, finalCanvas);
      map = h.result.current.local.openLocalProject(project, undefined, { onOpened });
    });
    expect(h.bridge.getActiveTaskCanvasId).not.toHaveBeenCalled();
    await act(async () => {
      write.reject(new Error("canvas write timed out"));
      await Promise.all([started, map]);
    });
    expectScope(h, project, "canvas-main");
    expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledWith(
      project.rootPath,
      projectInstanceIdentity(project)
    );
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      finalCanvas,
      projectInstanceIdentity(project)
    );
    expect(onOpened).toHaveBeenCalledOnce();
  });

  it.each([
    "another project",
    "settings"
  ] as const)("discards a waiting map after opening %s", async (destination) => {
    const h = await canvasSelectionHarness();
    const write = deferred<string>();
    const target = otherProject();
    const onOpened = vi.fn();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
    let selecting!: Promise<void>;
    let map!: Promise<void>;
    act(() => {
      selecting = h.result.current.local.openLocalProject(project, finalCanvas);
      map = h.result.current.local.openLocalProject(project, undefined, { onOpened });
    });
    if (destination === "another project") {
      await act(async () => h.result.current.local.openLocalProject(target));
      expectScope(h, target, "canvas-main");
    } else h.view.version += 1;
    await act(async () => {
      write.resolve(finalCanvas);
      await Promise.all([selecting, map]);
    });
    expect(h.bridge.getActiveTaskCanvasId).not.toHaveBeenCalledWith(
      project.rootPath,
      projectInstanceIdentity(project)
    );
    expectScope(
      h,
      destination === "another project" ? target : project,
      destination === "another project" ? "canvas-main" : finalCanvas
    );
    expect(onOpened).not.toHaveBeenCalled();
  });

  it.each([
    "resolve",
    "reject"
  ] as const)("ignores the old map's %s after another project takes over", async (outcome) => {
    const h = await canvasSelectionHarness();
    const write = deferred<string>();
    const read = deferred<string>();
    const target = otherProject();
    const onOpened = vi.fn();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockReturnValueOnce(read.promise);
    let selecting!: Promise<void>;
    let map!: Promise<void>;
    act(() => {
      selecting = h.result.current.local.openLocalProject(project, finalCanvas);
      map = h.result.current.local.openLocalProject(project, undefined, { onOpened });
    });
    await act(async () => write.resolve(finalCanvas));
    await waitFor(() =>
      expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledWith(
        project.rootPath,
        projectInstanceIdentity(project)
      )
    );
    await act(async () => h.result.current.local.openLocalProject(target));
    h.setError("latest error");
    await act(async () => {
      if (outcome === "resolve") read.resolve(finalCanvas);
      else read.reject(new Error("stale read failed"));
      await Promise.all([selecting, map]);
    });
    expectScope(h, target, "canvas-main");
    expect(h.setError).toHaveBeenLastCalledWith("latest error");
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectRoot: target.rootPath })
    );
    expect(onOpened).not.toHaveBeenCalled();
  });
});

const nativeHost: ExecutionHost = { kind: "native" };
const ubuntuHost: ExecutionHost = { kind: "wsl", distribution: "Ubuntu" };
const debianHost: ExecutionHost = { kind: "wsl", distribution: "Debian" };

function codexDetection(installed: boolean, executionHost = nativeHost): DesktopAgentDetection {
  return {
    kind: "codex",
    runnerKind: "cli",
    executionHost,
    name: "Codex",
    command: "codex",
    versionArgs: ["--version"],
    execArgs: ["exec", "-"],
    fullAccessArgs: ["exec", "-"],
    installed,
    version: installed ? "codex 1.0.0" : null,
    unavailableReason: installed ? null : "not found"
  };
}

async function mountAgentDetection(
  detectAgentTools: () => Promise<DesktopAgentDetection[]>,
  host: ExecutionHost
) {
  vi.stubGlobal("planweave", createDesktopBridgeMock({ detectAgentTools }));
  vi.resetModules();
  const { useDetectedAgents } = await import("../renderer/hooks/useDetectedAgents");
  return renderHook(({ host }) => useDetectedAgents(host), { initialProps: { host } });
}

function codexOption(agentDetections: DesktopAgentDetection[]) {
  const [option] = buildExecutorOptionViews({ executorOptions: ["codex"], agentDetections });
  return option;
}

describe("desktop agent detection request ownership", () => {
  it.each([
    { older: "startup", newestSettlesFirst: false },
    { older: "startup", newestSettlesFirst: true },
    { older: "refresh", newestSettlesFirst: false },
    { older: "refresh", newestSettlesFirst: true }
  ])("owns results and busy state after $older is superseded (newest settles first: $newestSettlesFirst)", async ({
    older,
    newestSettlesFirst
  }) => {
    const olderRequest = deferred<DesktopAgentDetection[]>();
    const newestRequest = deferred<DesktopAgentDetection[]>();
    const detect = vi.fn<() => Promise<DesktopAgentDetection[]>>();
    if (older === "refresh") detect.mockResolvedValueOnce([codexDetection(true)]);
    detect.mockReturnValueOnce(olderRequest.promise).mockReturnValueOnce(newestRequest.promise);
    const { result } = await mountAgentDetection(detect, nativeHost);
    if (older === "refresh") {
      await waitFor(() => expect(result.current.agentDetectionRefreshing).toBe(false));
    }
    const olderPublished = vi.fn();
    const newestPublished = vi.fn();
    act(() => {
      if (older === "refresh") void result.current.refreshAgentDetections(olderPublished);
      void result.current.refreshAgentDetections(newestPublished);
    });

    const installed = [codexDetection(true)];
    if (newestSettlesFirst) {
      await act(() => newestRequest.resolve(installed));
      expect(result.current.agentDetectionRefreshing).toBe(false);
    }
    await act(() => olderRequest.resolve([codexDetection(false)]));
    expect(result.current.agentDetectionRefreshing).toBe(!newestSettlesFirst);
    expect(codexOption(result.current.agentDetections)?.disabled).toBe(false);
    expect(olderPublished).not.toHaveBeenCalled();

    if (!newestSettlesFirst) await act(() => newestRequest.resolve(installed));
    expect(result.current.agentDetectionRefreshing).toBe(false);
    expect(codexOption(result.current.agentDetections)).toMatchObject({
      detected: true,
      disabled: false
    });
    expect(newestPublished).toHaveBeenCalledExactlyOnceWith(installed);
  });

  it.each([
    { from: "native", oldHost: nativeHost, to: "Ubuntu", newHost: ubuntuHost },
    { from: "Ubuntu", oldHost: ubuntuHost, to: "native", newHost: nativeHost },
    { from: "Ubuntu", oldHost: ubuntuHost, to: "Debian", newHost: debianHost }
  ])("hides the $from snapshot while detecting $to and ignores a late $from error", async ({
    oldHost,
    newHost
  }) => {
    const older = deferred<DesktopAgentDetection[]>();
    const newer = deferred<DesktopAgentDetection[]>();
    const detect = vi
      .fn<() => Promise<DesktopAgentDetection[]>>()
      .mockResolvedValueOnce([codexDetection(false, oldHost)])
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const { result, rerender } = await mountAgentDetection(detect, oldHost);
    await waitFor(() => expect(codexOption(result.current.agentDetections)?.disabled).toBe(true));

    act(() => {
      void result.current.refreshAgentDetections();
    });
    rerender({ host: newHost });
    expect(detect).toHaveBeenCalledTimes(3);
    expect(result.current.agentDetectionRefreshing).toBe(true);
    expect(codexOption(result.current.agentDetections)).toMatchObject({
      detected: null,
      disabled: false
    });

    await act(() => newer.resolve([codexDetection(true, newHost)]));
    await act(() => older.reject(new Error("obsolete host failed")));
    expect(result.current.agentDetectionRefreshing).toBe(false);
    expect(result.current.agentDetectionError).toBeNull();
    expect(result.current.agentDetections.map((detection) => detection.executionHost)).toEqual([
      newHost
    ]);
    expect(codexOption(result.current.agentDetections)).toMatchObject({
      detected: true,
      disabled: false
    });
  });

  it("keeps the newest failure visible when an older detection succeeds and recovers on retry", async () => {
    const startup = deferred<DesktopAgentDetection[]>();
    const failed = deferred<DesktopAgentDetection[]>();
    const detect = vi
      .fn<() => Promise<DesktopAgentDetection[]>>()
      .mockReturnValueOnce(startup.promise)
      .mockReturnValueOnce(failed.promise)
      .mockResolvedValueOnce([codexDetection(true)]);
    const { result } = await mountAgentDetection(detect, nativeHost);

    const published = vi.fn();
    act(() => {
      void result.current.refreshAgentDetections(published);
    });
    await act(() => failed.reject(new Error("newest detection failed")));
    await act(() => startup.resolve([codexDetection(true)]));
    expect(result.current.agentDetectionError).toBe("newest detection failed");
    expect(result.current.agentDetectionRefreshing).toBe(false);
    expect(result.current.agentDetections).toEqual([]);
    expect(published).not.toHaveBeenCalled();

    await act(() => result.current.refreshAgentDetections(published));
    expect(result.current.agentDetectionError).toBeNull();
    expect(codexOption(result.current.agentDetections)).toMatchObject({
      detected: true,
      disabled: false
    });
    expect(published).toHaveBeenCalledTimes(1);
  });

  it("discards a response whose host differs from the current WSL distribution", async () => {
    const detect = vi
      .fn<() => Promise<DesktopAgentDetection[]>>()
      .mockResolvedValueOnce([codexDetection(false, ubuntuHost)]);
    const { result } = await mountAgentDetection(detect, debianHost);

    await waitFor(() =>
      expect(result.current.agentDetectionError).toMatch(/different execution host/)
    );
    expect(codexOption(result.current.agentDetections)).toMatchObject({
      detected: null,
      disabled: false
    });
    expect(result.current.agentDetectionRefreshing).toBe(false);
  });

  it("retires the pending refresh when the hook unmounts and allows a fresh mount", async () => {
    const pending = deferred<DesktopAgentDetection[]>();
    const detect = vi
      .fn<() => Promise<DesktopAgentDetection[]>>()
      .mockResolvedValueOnce([codexDetection(true)])
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce([codexDetection(true)]);
    const { result, unmount } = await mountAgentDetection(detect, nativeHost);
    await waitFor(() => expect(result.current.agentDetectionRefreshing).toBe(false));

    const published = vi.fn();
    act(() => {
      void result.current.refreshAgentDetections(published);
    });
    unmount();
    const reopened = await mountAgentDetection(detect, nativeHost);
    await waitFor(() =>
      expect(codexOption(reopened.result.current.agentDetections)?.detected).toBe(true)
    );
    await act(() => pending.resolve([codexDetection(false)]));
    expect(published).not.toHaveBeenCalled();
    expect(codexOption(reopened.result.current.agentDetections)).toMatchObject({
      detected: true,
      disabled: false
    });
  });
});

describe("desktop renderer hook interfaces", () => {
  it("returns detected agent tools without deriving project executor options", async () => {
    const bridge = createDesktopBridgeMock({
      detectAgentTools: vi.fn().mockResolvedValue([
        {
          kind: "claude-code",
          runnerKind: "cli",
          executionHost: nativeHost,
          name: "Claude Code",
          command: "claude",
          versionArgs: ["--version"],
          execArgs: ["-p"],
          fullAccessArgs: ["--dangerously-skip-permissions", "-p"],
          installed: true,
          version: "claude 1.0.0",
          unavailableReason: null
        },
        {
          kind: "opencode",
          runnerKind: "cli",
          executionHost: nativeHost,
          name: "OpenCode",
          command: "opencode",
          versionArgs: ["--version"],
          execArgs: ["run", "-"],
          fullAccessArgs: ["run", "--auto", "-"],
          installed: true,
          version: "opencode 1.0.0",
          unavailableReason: null
        },
        {
          kind: "pi",
          runnerKind: "cli",
          executionHost: nativeHost,
          name: "Pi",
          command: "pi",
          versionArgs: ["--version"],
          execArgs: ["-p"],
          fullAccessArgs: ["-p"],
          installed: false,
          version: null,
          unavailableReason: "not found"
        }
      ])
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const { useDetectedAgents } = await import("../renderer/hooks/useDetectedAgents");

    const { result } = renderHook(() => useDetectedAgents(nativeHost));

    await waitFor(() =>
      expect(result.current.agentDetections.map((agent) => agent.kind)).toEqual([
        "claude-code",
        "opencode",
        "pi"
      ])
    );
    expect(result.current).not.toHaveProperty("executorOptions");
  });

  it("filters visible graph tasks only by search query", () => {
    const { result, rerender } = renderHook(({ query }) => useVisibleGraphTasks(graph, query), {
      initialProps: { query: "" }
    });

    expect([...result.current.visibleTaskIds]).toEqual(["T-ALPHA", "T-BETA"]);

    rerender({ query: "alpha" });

    expect(result.current.visibleTasks?.map((task) => task.taskId)).toEqual(["T-ALPHA"]);
    expect([...result.current.visibleTaskIds]).toEqual(["T-ALPHA"]);
  });

  it("keeps useDesktopProject as a compatible facade for project loading state", async () => {
    const bridge = createDesktopBridgeMock({
      listProjects: vi.fn().mockResolvedValue([project]),
      getDesktopProjectSnapshot: vi.fn().mockResolvedValue(projectSnapshot()),
      watchPackageFiles: vi.fn().mockResolvedValue(undefined)
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const { useDesktopProject } = await import("../renderer/hooks/useDesktopProject");

    const updateSettings = vi.fn();
    const { result } = renderHook(() =>
      useDesktopProject({
        planweaveHome: "",
        setError: vi.fn(),
        t: createTranslator("en"),
        updateSettings
      })
    );

    await waitFor(() => expect(result.current.selectedProject?.projectId).toBe(project.projectId));

    expect(result.current.graph?.graphVersion).toBe(graph.graphVersion);
    expect(result.current.selectedCanvasId).toBe("canvas-main");
    expect(result.current).toEqual(
      expect.objectContaining({
        loadProject: expect.any(Function),
        refreshProjectDerivedState: expect.any(Function),
        refreshRuntimeState: expect.any(Function),
        rollbackPendingImportRecovery: expect.any(Function),
        updateProjectPrompt: expect.any(Function)
      })
    );
    expect(updateSettings).toHaveBeenCalledWith({ runtimePath: project.workspaceRoot });
  });

  it("keeps Local project restoration off the collaboration bridge", async () => {
    const projectsResult = deferred<(typeof project)[]>();
    const bridge = createDesktopBridgeMock({
      listProjects: vi.fn(() => projectsResult.promise),
      getDesktopProjectSnapshot: vi.fn().mockResolvedValue(projectSnapshot()),
      watchPackageFiles: vi.fn().mockResolvedValue(undefined)
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const { useDesktopProject } = await import("../renderer/hooks/useDesktopProject");

    renderHook(() =>
      useDesktopProject({
        planweaveHome: "",
        setError: vi.fn(),
        t: createTranslator("en"),
        updateSettings: vi.fn()
      })
    );

    await waitFor(() => expect(bridge.listProjects).toHaveBeenCalledOnce());

    projectsResult.resolve([project]);
    await waitFor(() => expect(bridge.getDesktopProjectSnapshot).toHaveBeenCalled());
  });
});
