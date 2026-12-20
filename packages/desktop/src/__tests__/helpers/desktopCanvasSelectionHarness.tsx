import { act, renderHook } from "@testing-library/react";
import type {
  DesktopBridgeApi,
  DesktopLatestAutoRunSummary,
  DesktopProjectSummary,
  DesktopRuntimeRefreshSnapshot
} from "@planweave-ai/runtime";
import { useCallback } from "react";
import { describe, expect, it, vi } from "vitest";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import {
  deferred,
  project,
  projectDiagnostics,
  projectSnapshot,
  successfulFileSync
} from "./desktopProjectFixtures";
import { autoRunState } from "./autoRunControlHarness";
import type { DesktopSettingsUpdate } from "../../renderer/types";
import { createTranslator } from "../../renderer/i18n";

export async function harness(autoSelectInitialProject = false) {
  const view = { version: 0 };
  const bridge = createDesktopBridgeMock({
    listProjects: vi.fn().mockResolvedValue([project]),
    refreshPackageFileChanges: vi
      .fn<DesktopBridgeApi["refreshPackageFileChanges"]>()
      .mockResolvedValue(successfulFileSync),
    getActiveTaskCanvasId: vi
      .fn<DesktopBridgeApi["getActiveTaskCanvasId"]>()
      .mockResolvedValue("canvas-main"),
    selectTaskCanvas: vi.fn<DesktopBridgeApi["selectTaskCanvas"]>(async (_root, id) => id),
    getDesktopProjectSnapshot: vi.fn<DesktopBridgeApi["getDesktopProjectSnapshot"]>(async (ref) => {
      const snapshot = projectSnapshot();
      return projectSnapshot({
        graph: snapshot.graph && {
          ...snapshot.graph,
          projectTitle: `${ref.projectRoot}:${ref.canvasId}`
        }
      });
    }),
    getDesktopGraphDiagnostics: vi.fn().mockResolvedValue(projectDiagnostics()),
    getLatestAutoRunSummaryWithDiagnostics: vi.fn<
      DesktopBridgeApi["getLatestAutoRunSummaryWithDiagnostics"]
    >(async (ref) => ({
      state: autoRunState({
        projectRoot: ref.projectRoot,
        canvasId: ref.canvasId ?? null,
        runId: `RUN-${ref.projectRoot}-${ref.canvasId}`
      }),
      diagnostics: [{ code: `summary-${ref.canvasId}`, message: "Current scope" }]
    }))
  });
  vi.stubGlobal("planweave", bridge);
  vi.resetModules();
  const { useDesktopErrorState } = await import("../../renderer/hooks/useDesktopErrorState");
  const { useDesktopProject } = await import("../../renderer/hooks/useDesktopProject");
  const { useDesktopProjectSession } = await import(
    "../../renderer/hooks/useDesktopProjectSession"
  );
  const { useLocalProjectActions } = await import("../../renderer/hooks/useLocalProjectActions");
  const setError = vi.fn();
  const clearSelectedBlockRecords = vi.fn();
  const updateSettings = vi.fn();
  const hook = renderHook(
    ({
      home,
      updateSettings
    }: {
      home: string;
      updateSettings: (update: DesktopSettingsUpdate) => void;
    }) => {
      const { error, setError: showError, captureErrorClear } = useDesktopErrorState();
      const reportError = useCallback(
        (message: string | null) => {
          setError(message);
          showError(message);
        },
        [showError]
      );
      const state = useDesktopProject({
        captureErrorClear,
        planweaveHome: home,
        autoSelectInitialProject,
        setError: reportError,
        t: createTranslator("en"),
        updateSettings
      });
      const session = useDesktopProjectSession({
        captureErrorClear,
        projectState: state,
        language: "en",
        setError: reportError,
        clearSelectedBlockRecords,
        selectBlock: vi.fn(),
        setActiveView: vi.fn(),
        setBlockInspectorOpen: vi.fn(),
        setSelectedBlock: vi.fn(),
        setSelectedRunRecord: vi.fn()
      });
      const local = useLocalProjectActions({
        desktopProject: state,
        clearRemoteWorkspace: vi.fn(),
        captureViewNavigation: () => {
          const version = view.version;
          return () => view.version === version;
        },
        getPendingCanvasWrites: session.getPendingCanvasWrites,
        invalidateCanvasReload: session.invalidateCanvasReload,
        openProjectInSession: session.openProject,
        setError: reportError
      });
      return { state, session, local, error, reportError };
    },
    { initialProps: { home: "/tmp/selection-home-a", updateSettings } }
  );
  await act(async () => {
    await hook.result.current.session.openProject(project, "canvas-main", {
      recordCanvasSelection: false
    });
  });
  return { ...hook, bridge, setError, clearSelectedBlockRecords, updateSettings, view };
}

export function otherProject(): DesktopProjectSummary {
  return {
    ...project,
    projectId: "P-B",
    rootPath: "/tmp/selection-project-b",
    workspaceRoot: "/tmp/selection-workspace-b"
  };
}

export function expectScope(
  h: Awaited<ReturnType<typeof harness>>,
  target: DesktopProjectSummary,
  canvasId: string
) {
  expect(h.result.current.state.selectedProject?.rootPath).toBe(target.rootPath);
  expect(h.result.current.state.selectedCanvasId).toBe(canvasId);
  expect(h.result.current.state.graph?.projectTitle).toBe(`${target.rootPath}:${canvasId}`);
  expect(h.result.current.session.autoRunState).toMatchObject({
    projectRoot: target.rootPath,
    canvasId
  });
  expect(h.result.current.session.autoRunDiagnostics).toEqual([
    { code: `summary-${canvasId}`, message: "Current scope" }
  ]);
  expect(h.result.current.state.projectLoading).toBe(false);
}

type SelectionHarness = Awaited<ReturnType<typeof harness>>;

function selectionSummary(stepCount: number, canvasId = "canvas-b") {
  return {
    state: autoRunState({
      canvasId,
      runId: `RUN-${project.rootPath}-${canvasId}`,
      stepCount,
      updatedAt: `2026-05-23T00:00:0${stepCount}.000Z`
    }),
    diagnostics: [{ code: `summary-${stepCount}`, message: "Selection summary" }]
  };
}

function expectSelectionSummary(h: SelectionHarness, expected: DesktopLatestAutoRunSummary) {
  expect(h.result.current.session.autoRunState).toEqual(expected.state);
  expect(h.result.current.session.autoRunDiagnostics).toEqual(expected.diagnostics);
}

async function beginSelectionRead() {
  const h = await harness();
  const previous = h.result.current.session.autoRunCoordinator;
  const initial = previous.snapshot();
  const selection = deferred<string>();
  const snapshot = deferred<ReturnType<typeof projectSnapshot>>();
  const first = deferred<DesktopLatestAutoRunSummary>();
  const reportError = vi.fn();
  vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(selection.promise);
  const load = vi
    .mocked(h.bridge.getDesktopProjectSnapshot)
    .mockClear()
    .mockReturnValueOnce(snapshot.promise);
  const read = vi
    .mocked(h.bridge.getLatestAutoRunSummaryWithDiagnostics)
    .mockClear()
    .mockReturnValueOnce(first.promise);
  let opening!: Promise<void>;
  act(() => {
    opening = h.result.current.session.openProject(project, "canvas-b", { reportError });
  });
  expect(read).toHaveBeenCalledExactlyOnceWith({
    projectRoot: project.rootPath,
    canvasId: "canvas-b"
  });
  expect(load).not.toHaveBeenCalled();
  expect(h.result.current.session.autoRunCoordinator).not.toBe(previous);
  await act(async () => {
    selection.resolve("canvas-b");
  });
  expect(load).toHaveBeenCalledTimes(1);
  expect(h.result.current.state.projectLoading).toBe(true);
  const releaseSnapshot = () => {
    const value = projectSnapshot();
    snapshot.resolve({
      ...value,
      graph: value.graph && { ...value.graph, projectTitle: `${project.rootPath}:canvas-b` }
    });
  };
  h.setError.mockClear();
  return { h, first, opening, reportError, read, releaseSnapshot, previous, initial };
}

async function beginLoadSummary() {
  const pending = await beginSelectionRead();
  const second = deferred<DesktopLatestAutoRunSummary>();
  pending.read.mockReturnValueOnce(second.promise);
  await act(async () => {
    pending.releaseSnapshot();
  });
  expect(pending.read).toHaveBeenCalledTimes(2);
  expect(pending.read).toHaveBeenLastCalledWith({
    projectRoot: project.rootPath,
    canvasId: "canvas-b"
  });
  expect(pending.h.result.current.state.graph?.projectTitle).toBe(`${project.rootPath}:canvas-b`);
  return { ...pending, second };
}

export function registerSelectionSummaryTests() {
  describe("Auto Run reads during canvas selection", () => {
    const empty = { state: null, diagnostics: [] };
    const results = ["resolve", "reject"] as const;
    it.each(
      results.flatMap((first) =>
        results.flatMap((second) => [true, false].map((late) => ({ first, second, late })))
      )
    )("keeps the load read when the effect returns $first, load returns $second, late effect $late", async (order) => {
      const { h, first, second, opening, reportError, previous, initial, read } =
        await beginLoadSummary();
      const finishEffect = () =>
        act(async () => {
          if (order.first === "resolve") first.resolve(selectionSummary(3));
          else first.reject(new Error("OLD-EFFECT"));
        });
      if (!order.late) {
        await finishEffect();
        expectSelectionSummary(h, empty);
        expect(reportError).not.toHaveBeenCalled();
      }
      await act(async () => {
        if (order.second === "resolve") second.resolve(selectionSummary(2));
        else second.reject(new Error("CURRENT-LOAD"));
        await opening;
      });
      const expected = order.second === "resolve" ? selectionSummary(2) : empty;
      expectSelectionSummary(h, expected);
      if (order.late) await finishEffect();
      expectSelectionSummary(h, expected);
      expect(h.result.current.state.projectLoading).toBe(false);
      expect(read).toHaveBeenCalledTimes(2);
      expect(previous.snapshot()).toEqual(initial);
      expect(h.setError).not.toHaveBeenCalledWith("OLD-EFFECT");
      if (order.second === "reject")
        expect(reportError).toHaveBeenCalledExactlyOnceWith("CURRENT-LOAD");
      else expect(reportError).not.toHaveBeenCalled();
    });

    it.each(
      (["ordinary", "runtime"] as const).flatMap((source) =>
        [true, false].map((late) => ({ source, late }))
      )
    )("preserves a newer $source read started during loading, late reply $late", async ({
      source,
      late
    }) => {
      const { h, first, opening, reportError, read, releaseSnapshot } = await beginSelectionRead();
      const newer = deferred<DesktopLatestAutoRunSummary & DesktopRuntimeRefreshSnapshot>();
      const runtime = vi.mocked(h.bridge.getDesktopRuntimeRefresh).mockClear();
      if (source === "ordinary") read.mockReturnValueOnce(newer.promise);
      else runtime.mockReturnValueOnce(newer.promise);
      let pending!: Promise<unknown>;
      act(() => {
        pending =
          source === "ordinary"
            ? h.result.current.session.refreshLatestAutoRunSummary()
            : h.result.current.state.refreshRuntimeState();
      });
      const latest = selectionSummary(4);
      const finishNewer = () =>
        act(async () => {
          newer.resolve({ ...latest, latestAutoRun: latest.state, errors: [] });
          await pending;
        });
      if (!late) {
        await finishNewer();
        expectSelectionSummary(h, latest);
      }
      await act(async () => {
        releaseSnapshot();
        await opening;
        first.resolve(selectionSummary(5));
      });
      expectSelectionSummary(h, late ? empty : latest);
      if (late) await finishNewer();
      expectSelectionSummary(h, latest);
      expect(runtime).toHaveBeenCalledTimes(source === "runtime" ? 1 : 0);
      expect(read).toHaveBeenCalledTimes(source === "ordinary" ? 2 : 1);
      expect(reportError).not.toHaveBeenCalled();
    });

    it.each(
      (["switch", "unmount"] as const).flatMap((exit) => results.map((reply) => ({ exit, reply })))
    )("discards both reads after $exit when the load read returns $reply", async ({
      exit,
      reply
    }) => {
      const { h, first, second, opening, reportError, previous, initial } =
        await beginLoadSummary();
      const destination = h.result.current.session.autoRunCoordinator;
      if (exit === "switch") {
        await act(async () => h.result.current.session.openProject(project, "canvas-c"));
        expectScope(h, project, "canvas-c");
      } else h.unmount();
      h.setError.mockClear();
      await act(async () => {
        first.reject(new Error("OLD-EFFECT"));
        if (reply === "resolve") second.resolve(selectionSummary(2));
        else second.reject(new Error("OLD-LOAD"));
        await opening;
      });
      expect(reportError).not.toHaveBeenCalled();
      expect(h.setError).not.toHaveBeenCalled();
      expect(previous.snapshot()).toEqual(initial);
      expect(destination.snapshot()).toEqual(empty);
      if (exit === "switch") expectScope(h, project, "canvas-c");
    });

    it.each([
      "round trip",
      "replacement"
    ] as const)("does not let an old callback supersede a current read after a %s", async (change) => {
      const h = await harness();
      const stale = h.result.current.session.refreshLatestAutoRunSummary;
      const open = (target: DesktopProjectSummary, canvasId: string) =>
        act(async () =>
          h.result.current.session.openProject(target, canvasId, { recordCanvasSelection: false })
        );
      if (change === "round trip") {
        await open(project, "canvas-b");
        await open(project, "canvas-main");
      } else await open({ ...project, createdAt: "2026-05-24T00:00:00.000Z" }, "canvas-main");
      const fresh = deferred<DesktopLatestAutoRunSummary>();
      const read = vi
        .mocked(h.bridge.getLatestAutoRunSummaryWithDiagnostics)
        .mockClear()
        .mockReturnValueOnce(fresh.promise);
      let pending!: Promise<unknown>;
      act(() => {
        pending = h.result.current.session.refreshLatestAutoRunSummary();
      });
      const latest = selectionSummary(4, "canvas-main");
      await act(async () => {
        await stale();
        fresh.resolve(latest);
        await pending;
      });
      expect(read).toHaveBeenCalledExactlyOnceWith({
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      });
      expectSelectionSummary(h, latest);
    });
  });
}
