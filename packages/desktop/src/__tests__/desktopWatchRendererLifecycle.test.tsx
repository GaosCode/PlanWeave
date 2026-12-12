/* @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import type {
  DesktopPackageFileChangeEvent,
  DesktopRuntimeStateChangeEvent,
  DesktopWatchRegistration
} from "@planweave-ai/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../renderer/i18n";
import { createDesktopBridgeMock } from "./desktopBridgeMock";
import { deferred, project, projectSnapshot } from "./helpers/desktopProjectFixtures";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";
import { graph } from "./helpers/graphFixtures";

afterEach(cleanupRendererTestEnvironment);

const projectA = { ...project, workspaceRoot: "/home-a/projects/shared" };
const projectB = { ...project, workspaceRoot: "/home-b/projects/shared" };
const syncResult = {
  ok: true,
  fullRefresh: false,
  primed: false,
  diagnostics: [],
  dirtyPromptRefs: [],
  affectedTasks: [],
  refreshedPromptCount: 0,
  refreshConcurrency: 4
};

async function setup() {
  const runtimeListeners = new Set<(event: DesktopRuntimeStateChangeEvent) => void>();
  const packageListeners = new Set<(event: DesktopPackageFileChangeEvent) => void>();
  const api = createDesktopBridgeMock({
    listProjects: vi.fn().mockResolvedValue([]),
    getDesktopProjectSnapshot: vi.fn().mockResolvedValue(projectSnapshot()),
    getGraphViewModel: vi.fn().mockResolvedValue(graph),
    watchPackageFiles: vi.fn().mockResolvedValue(undefined),
    watchRuntimeState: vi.fn().mockResolvedValue(undefined),
    refreshPackageFileChanges: vi.fn().mockResolvedValue(syncResult),
    onRuntimeStateChanged: (listener) => {
      runtimeListeners.add(listener);
      return () => runtimeListeners.delete(listener);
    },
    onPackageFileChanged: (listener) => {
      packageListeners.add(listener);
      return () => packageListeners.delete(listener);
    }
  });
  vi.stubGlobal("planweave", api);
  vi.resetModules();
  const { useDesktopProject } = await import("../renderer/hooks/useDesktopProject");
  const { useDesktopProjectSession } = await import("../renderer/hooks/useDesktopProjectSession");
  const { usePackageFileSync } = await import("../renderer/hooks/usePackageFileSync");
  const { useDesktopErrorState } = await import("../renderer/hooks/useDesktopErrorState");
  const setError = vi.fn();
  const setFileSyncResult = vi.fn();
  const updateSettings = vi.fn();
  const t = createTranslator("en");
  const hook = renderHook(
    ({ home }) => {
      const { captureErrorClear, error, setError: publish } = useDesktopErrorState();
      setError.mockImplementation(publish);
      const state = useDesktopProject({
        captureErrorClear,
        planweaveHome: home,
        setError,
        updateSettings,
        t
      });
      const session = useDesktopProjectSession({
        captureErrorClear,
        projectState: state,
        language: "en",
        setError,
        clearSelectedBlockRecords: vi.fn(),
        selectBlock: vi.fn(),
        setActiveView: vi.fn(),
        setBlockInspectorOpen: vi.fn(),
        setSelectedBlock: vi.fn(),
        setSelectedRunRecord: vi.fn()
      });
      usePackageFileSync({
        captureErrorClear,
        selectedProject: state.selectedProject,
        selectedCanvasId: state.selectedCanvasId,
        reloadCurrentCanvas: session.reloadCurrentCanvas,
        refreshProjectDerivedState: state.refreshProjectDerivedState,
        setError,
        setFileSyncDiagnostics: vi.fn(),
        setFileSyncResult,
        setLastFileChange: vi.fn()
      });
      return { ...state, error, reloadCurrentCanvas: session.reloadCurrentCanvas };
    },
    { initialProps: { home: "/home-a" } }
  );
  await waitFor(() => expect(hook.result.current.projectLoading).toBe(false));
  await act(async () => hook.result.current.loadProject(projectA));
  const registration = (kind: "runtime" | "package"): DesktopWatchRegistration => {
    const calls =
      kind === "runtime"
        ? vi.mocked(api.watchRuntimeState).mock.calls
        : vi.mocked(api.watchPackageFiles).mock.calls;
    const ref = calls.at(-1)?.[0];
    if (!ref) throw new Error("Expected an admitted watch registration.");
    return ref;
  };
  const emit = (
    kind: "runtime" | "package",
    ref: DesktopWatchRegistration,
    backendKind: "polling" | "native" = "native"
  ) => {
    if (kind === "runtime") {
      const event = {
        ...ref,
        canvasId: ref.canvasId ?? null,
        stateFile: "state.json",
        changedAt: "2026-10-13T00:00:00Z"
      };
      for (const listener of runtimeListeners) listener(event);
    } else {
      const event = {
        ...ref,
        paths: ["package/manifest.json"],
        backendKind,
        triggeredAt: "2026-10-13T00:00:00Z"
      };
      for (const listener of packageListeners) listener(event);
    }
  };
  const switchHome = async (home: string) => {
    hook.rerender({ home });
    await act(async () =>
      hook.result.current.loadProject(home === "/home-b" ? projectB : projectA)
    );
  };
  return {
    ...hook,
    api,
    registration,
    emit,
    switchHome,
    setError,
    setFileSyncResult
  };
}

describe("renderer watch registration lifecycle", () => {
  it.each([
    "native",
    "polling"
  ] as const)("records a %s revision before the renamed graph can handle events", async (backendKind) => {
    const h = await setup();
    const moved = {
      ...projectA,
      projectId: "shared",
      kind: "managed" as const,
      sourceRoot: null,
      rootPath: projectA.workspaceRoot,
      managedDirectoryIdentity: { dev: 1, ino: 42, birthtimeMs: 299 }
    };
    vi.mocked(h.api.listProjects).mockResolvedValue([moved]);
    const late = deferred<ReturnType<typeof projectSnapshot>>();
    const read = vi.mocked(h.api.getDesktopProjectSnapshot);
    read
      .mockClear()
      .mockResolvedValueOnce(projectSnapshot())
      .mockReturnValueOnce(late.promise)
      .mockResolvedValue(projectSnapshot({ graph: { ...graph, projectTitle: "only revision" } }));
    const loading = h.result.current.loadProject(moved, moved.activeCanvasId, undefined, {
      afterProjectRename: true
    });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    const registration = h.registration("package");
    h.setFileSyncResult.mockClear();
    await act(async () => {
      h.emit("package", registration, backendKind);
      expect(h.setFileSyncResult).not.toHaveBeenCalled();
      late.resolve(projectSnapshot({ graph: { ...graph, projectTitle: "stale" } }));
      await loading;
    });
    expect(h.result.current.graph?.projectTitle).toBe("only revision");
    expect(read).toHaveBeenCalledTimes(3);
    expect(h.registration("package")).toEqual(registration);
    expect(h.api.unwatchPackageFiles).not.toHaveBeenCalledWith(registration);
    expect(h.setFileSyncResult).not.toHaveBeenCalled();
  });

  it.each([
    "success",
    "failure"
  ] as const)("retires only a pending subscription on late %s", async (outcome) => {
    const h = await setup();
    const pending = deferred<void>();
    vi.mocked(h.api.watchPackageFiles).mockReturnValueOnce(pending.promise);
    const loading = h.result.current.loadProject(projectA, "default");
    await waitFor(() => expect(h.registration("package").canvasId).toBe("default"));
    const retired = h.registration("package");
    h.setFileSyncResult.mockClear();
    await act(async () => h.emit("package", retired));
    const pendingEvents = h.setFileSyncResult.mock.calls.length;
    await h.switchHome("/home-b");
    const active = h.registration("package");
    const unwatch = vi.mocked(h.api.unwatchPackageFiles);
    expect(unwatch).toHaveBeenCalledWith(retired);
    unwatch.mockClear();
    h.setError.mockClear();
    await act(async () => {
      if (outcome === "success") pending.resolve();
      else pending.reject(new Error("retired watch failure"));
      await loading;
    });
    if (outcome === "success") expect(unwatch).toHaveBeenCalledWith(retired);
    expect(unwatch).not.toHaveBeenCalledWith(active);
    expect(h.setError).not.toHaveBeenCalledWith("retired watch failure");
    expect(pendingEvents).toBe(0);
    expect(h.registration("package")).toEqual(active);
    h.setFileSyncResult.mockClear();
    await act(async () => h.emit("package", retired));
    expect(h.setFileSyncResult).not.toHaveBeenCalled();
    await act(async () => h.emit("package", active));
    expect(h.setFileSyncResult).toHaveBeenCalledOnce();
  });

  it.each([
    "runtime",
    "package"
  ] as const)("drops retired %s events across shared-source Home switches and ABA", async (kind) => {
    const h = await setup();
    const firstA = h.registration(kind);
    await h.switchHome("/home-b");
    const firstB = h.registration(kind);
    await h.switchHome("/home-a");
    const currentA = h.registration(kind);
    vi.mocked(h.api.getGraphViewModel).mockClear();
    vi.mocked(h.api.refreshPackageFileChanges).mockClear();
    h.setFileSyncResult.mockClear();
    await act(async () => {
      h.emit(kind, firstA);
      h.emit(kind, firstB);
    });
    expect(h.api.getGraphViewModel).not.toHaveBeenCalled();
    expect(h.api.refreshPackageFileChanges).not.toHaveBeenCalled();
    expect(h.setFileSyncResult).not.toHaveBeenCalled();
    expect(
      new Set([firstA.registrationId, firstB.registrationId, currentA.registrationId]).size
    ).toBe(3);
    await act(async () => h.emit(kind, currentA));
    if (kind === "runtime") expect(h.api.getGraphViewModel).toHaveBeenCalledOnce();
    else expect(h.api.refreshPackageFileChanges).toHaveBeenCalledOnce();
  });

  it.each([
    "no graph",
    "unreadable",
    "diagnostics rejected"
  ])("does not start file sync or install a watch for an ordinary open with %s", async (failure) => {
    const h = await setup();
    const read = vi.mocked(h.api.getDesktopProjectSnapshot);
    if (failure === "no graph") read.mockResolvedValueOnce(projectSnapshot({ graph: null }));
    if (failure === "unreadable") read.mockRejectedValueOnce(new Error(failure));
    if (failure === "diagnostics rejected")
      vi.mocked(h.api.getDesktopGraphDiagnostics).mockRejectedValueOnce(new Error(failure));
    vi.mocked(h.api.refreshPackageFileChanges).mockClear();
    vi.mocked(h.api.watchPackageFiles).mockClear();
    await act(async () => h.result.current.loadProject(projectB, "default"));
    expect(h.api.refreshPackageFileChanges).not.toHaveBeenCalled();
    expect(h.api.watchPackageFiles).not.toHaveBeenCalled();
    if (failure !== "no graph") expect(h.setError).toHaveBeenCalledWith(failure);
  });

  it.each([
    "prepared snapshot",
    "pending registration",
    "ordinary open"
  ])("publishes the first unsignalled edit during %s", async (phase) => {
    const h = await setup();
    const entered = deferred<void>();
    const release = deferred<void>();
    let title = "original title";
    const read = vi.mocked(h.api.getDesktopProjectSnapshot);
    read.mockImplementation(async () =>
      projectSnapshot({ graph: { ...graph, projectTitle: title } })
    );
    if (phase === "prepared snapshot") {
      read.mockImplementationOnce(async () => {
        const captured = projectSnapshot({ graph: { ...graph, projectTitle: title } });
        entered.resolve();
        await release.promise;
        return captured;
      });
    } else {
      vi.mocked(h.api.watchPackageFiles).mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
      });
    }
    vi.mocked(h.api.getActiveTaskCanvasId).mockResolvedValue("default");
    await act(async () => {
      const loading =
        phase === "ordinary open"
          ? h.result.current.loadProject(projectA, "default")
          : h.result.current.reloadCurrentCanvas();
      await entered.promise;
      title = "first edit";
      if (phase === "ordinary open")
        vi.mocked(h.api.refreshPackageFileChanges).mockResolvedValueOnce({
          ...syncResult,
          fullRefresh: true
        });
      release.resolve();
      await loading;
    });
    expect(h.result.current.graph?.projectTitle).toBe("first edit");
    expect(h.result.current.selectedCanvasId).toBe("default");
    expect(h.registration("package").canvasId).toBe("default");
    expect(h.api.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it.each([
    "newer event",
    "newer event then reject",
    "newer event still syncing",
    "newer event still syncing then reject",
    "switch",
    "switch then reject"
  ])("keeps the current graph and registration when the catch-up read settles after %s", async (route) => {
    const h = await setup();
    const old = deferred<ReturnType<typeof projectSnapshot>>();
    const sync = deferred<typeof syncResult>();
    const stillSyncing = route.includes("still syncing");
    const read = vi.mocked(h.api.getDesktopProjectSnapshot);
    const fresh = projectSnapshot({ graph: { ...graph, projectTitle: "newest" } });
    vi.mocked(h.api.getActiveTaskCanvasId).mockResolvedValue("default");
    read
      .mockResolvedValueOnce(projectSnapshot())
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue(fresh);
    const loading = h.result.current.reloadCurrentCanvas();
    await waitFor(() =>
      expect(read.mock.calls.filter(([ref]) => ref.canvasId === "default")).toHaveLength(2)
    );
    if (stillSyncing) vi.mocked(h.api.refreshPackageFileChanges).mockReturnValueOnce(sync.promise);
    if (route.startsWith("switch")) {
      await h.switchHome("/home-b");
    } else {
      await act(async () => h.emit("package", h.registration("package")));
    }
    const owner = h.registration("package");
    if (!stillSyncing) expect(h.result.current.graph?.projectTitle).toBe("newest");
    h.setError.mockClear();
    await act(async () => {
      if (route.endsWith("reject")) old.reject(new Error("obsolete read"));
      else old.resolve(projectSnapshot({ graph: { ...graph, projectTitle: "obsolete" } }));
      await loading;
    });
    expect(h.setError).not.toHaveBeenCalledWith("obsolete read");
    await act(async () => sync.resolve(syncResult));
    expect(h.result.current.graph?.projectTitle).toBe("newest");
    expect(h.registration("package")).toEqual(owner);
    expect(h.api.unwatchPackageFiles).not.toHaveBeenCalledWith(owner);
    expect(h.setError).not.toHaveBeenCalledWith("obsolete read");
  });

  it.each([
    "success",
    "failure"
  ])("ignores a prompt %s after the current registration has received a newer event", async (outcome) => {
    const h = await setup();
    const oldPrompt = deferred<string>();
    const pendingSync = deferred<typeof syncResult>();
    const read = vi.mocked(h.api.readProjectPrompt);
    read.mockClear().mockReturnValueOnce(oldPrompt.promise);
    const snapshot = vi.mocked(h.api.getDesktopProjectSnapshot);
    snapshot.mockResolvedValue(projectSnapshot({ projectPromptMarkdown: "first" }));
    const loading = h.result.current.loadProject(projectA, "default");
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    const owner = h.registration("package");
    vi.mocked(h.api.refreshPackageFileChanges).mockReturnValueOnce(pendingSync.promise);
    snapshot.mockResolvedValue(projectSnapshot({ projectPromptMarkdown: "newer" }));
    await act(async () => h.emit("package", owner));
    h.setError.mockClear();
    await act(async () => {
      if (outcome === "success") oldPrompt.resolve("older");
      else oldPrompt.reject(new Error("old read rejected"));
      await loading;
    });
    expect(h.result.current.projectPromptMarkdown).toBe("newer");
    expect(h.setError).not.toHaveBeenCalled();
    await act(async () => pendingSync.resolve(syncResult));
    expect(h.result.current.projectPromptMarkdown).toBe("newer");
    expect(h.registration("package")).toEqual(owner);
  });

  it("lets a new workspace refresh complete while the old workspace's request remains pending", async () => {
    const h = await setup();
    const pending = deferred<typeof syncResult>();
    vi.mocked(h.api.refreshPackageFileChanges).mockReturnValueOnce(pending.promise);
    try {
      act(() => h.emit("package", h.registration("package")));
      await h.switchHome("/home-b");
      h.setFileSyncResult.mockClear();
      await act(async () => h.emit("package", h.registration("package")));
      expect(h.setFileSyncResult).toHaveBeenCalledOnce();
      await act(async () => pending.resolve({ ...syncResult, ok: false, diagnostics: [] }));
      expect(h.setFileSyncResult).toHaveBeenCalledOnce();
      expect(h.setError).not.toHaveBeenCalledWith("");
    } finally {
      await act(async () => pending.resolve(syncResult));
    }
  });
});

for (const mode of ["diagnostic", "ipc", "derived", "partial", "full", "queued", "mid-read"]) {
  it.each([
    "sync first",
    "refresh first"
  ])(`file sync error ${mode} preserves the newest action (%s)`, async (order) => {
    const h = await setup();
    const gate = deferred<void>();
    const read = vi.mocked(h.api.getDesktopProjectSnapshot).mockClear();
    const sync = vi.mocked(h.api.refreshPackageFileChanges).mockClear();
    const catalog = "EACCES: projects";
    const failCatalog = async () => {
      vi.mocked(h.api.listProjects).mockRejectedValueOnce(new Error(catalog));
      await act(async () => {
        await h.result.current.refreshProjects();
      });
      expect(h.result.current.error).toBe(catalog);
    };
    const notify = () => h.emit("package", h.registration("package"));
    const diagnostic = {
      code: "file_conflict",
      message: "invalid manifest",
      path: "manifest.json"
    };
    if (mode === "queued")
      sync.mockImplementationOnce(async () => {
        await gate.promise;
        return syncResult;
      });
    sync.mockImplementationOnce(async () => {
      if (mode !== "queued" && mode !== "mid-read") await gate.promise;
      if (mode === "ipc") throw new Error("sync IPC");
      if (mode === "full" || mode === "partial")
        return { ...syncResult, fullRefresh: mode === "full" };
      return { ...syncResult, ok: false, diagnostics: [diagnostic] };
    });
    vi.mocked(h.api.getActiveTaskCanvasId).mockResolvedValueOnce("canvas-main");
    if (mode === "partial" || mode === "full")
      read.mockResolvedValueOnce(
        projectSnapshot({
          errors: ["derived diagnostic"],
          diagnostics: [{ ...diagnostic, message: "derived diagnostic" }]
        })
      );
    if (mode === "derived" || mode === "mid-read")
      read.mockImplementationOnce(async () => {
        if (mode === "mid-read") await gate.promise;
        throw new Error("snapshot rejected");
      });
    await act(async () => {
      notify();
      if (mode === "queued") notify();
    });
    expect(sync).toHaveBeenCalledTimes(1);
    if (mode === "mid-read") expect(h.result.current.error).toBe("invalid manifest");
    if (order === "refresh first") await failCatalog();
    await act(async () => gate.resolve());
    if (order === "sync first") {
      const expected =
        mode === "ipc"
          ? "sync IPC"
          : mode === "derived" || mode === "mid-read"
            ? "invalid manifest\nsnapshot rejected"
            : mode === "partial" || mode === "full"
              ? "derived diagnostic"
              : "invalid manifest";
      expect(h.result.current.error).toBe(expected);
      await failCatalog();
    }
    expect(h.result.current.error).toBe(catalog);
    expect(read).toHaveBeenCalledTimes(mode === "ipc" ? 0 : mode === "queued" ? 2 : 1);
    if (["queued", "derived", "diagnostic", "mid-read"].includes(mode))
      expect(h.setFileSyncResult).toHaveBeenLastCalledWith(
        expect.objectContaining({ diagnostics: [diagnostic] })
      );
  });
}
