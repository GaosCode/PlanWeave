import { useCallback, useLayoutEffect, useRef } from "react";
import type {
  DesktopBridgeApi,
  DesktopGraphViewModel,
  DesktopLayout,
  DesktopProjectExecutionPlan,
  DesktopProjectSnapshot,
  DesktopRuntimeRefreshSnapshot,
  DesktopStatistics,
  DesktopTodoGroups,
  PendingImportTransaction,
  ProjectPromptPolicy,
  ValidationIssue
} from "@planweave-ai/runtime";
import { type ProjectIdentity } from "@planweave-ai/runtime/browser";
import { nextDesktopSelection, type DesktopSelection } from "./desktopSelection";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import { bridge } from "../bridge";
import { isDesktopPerformanceDiagnostic } from "../diagnostics";

export type ApplyDesktopProjectSnapshotOptions = {
  reportError?: (message: string) => void;
  includeLayout?: boolean;
  includePrompt?: boolean;
  requireCurrentCanvas?: boolean;
  requireGraph?: boolean;
  throwOnErrors?: boolean;
  isOwnerCurrent?: () => boolean;
};

export function requireDesktopSnapshotGraph(snapshot: DesktopProjectSnapshot): void {
  if (!snapshot.graph)
    throw new Error(snapshot.errors.join("\n") || "The current canvas snapshot has no graph.");
}

export type CurrentDesktopCanvasRef = {
  canvasId: string | null;
  hasGraph: boolean;
  projectRoot: string | null;
};

export type DesktopSelectionReceipt = {
  isCurrent: () => boolean;
  layoutPublication?: (
    saved: DesktopLayout | null,
    latest: () => boolean,
    reportError: (message: string | null) => void
  ) => Promise<void>;
};

type SnapshotWriteScope = {
  graph: boolean;
  derived: boolean;
  layout: boolean;
  prompt: boolean;
  promptPolicy: boolean;
};

function snapshotDiagnosticDomain(diagnostic: ValidationIssue): keyof SnapshotWriteScope {
  if (diagnostic.code !== "desktop_snapshot_part_failed") return "derived";
  switch (diagnostic.path) {
    case "graph":
      return "graph";
    case "layout":
      return "layout";
    case "projectPromptMarkdown":
      return "prompt";
    case "projectPromptPolicy":
      return "promptPolicy";
    case "todoGroups":
    case "executionPlan":
    case "statistics":
    case "pendingImportRecoveries":
      return "derived";
    default:
      throw new Error(`Unknown desktop snapshot diagnostic part: ${diagnostic.path}`);
  }
}

export type ProjectReadFailure = { message: string; prompt?: boolean };

type UseDesktopProjectSnapshotArgs = {
  captureErrorClear?: CaptureDesktopErrorClear;
  planweaveHome: string;
  selectedCanvasId: string | null;
  selectedProject: ProjectIdentity | null;
  setExecutionPlan: (value: DesktopProjectExecutionPlan | null) => void;
  setGraph: (value: DesktopGraphViewModel | null, readSequence: number) => void;
  setGraphDiagnostics: (value: ValidationIssue[]) => void;
  setLayout: (value: DesktopLayout | null) => void;
  setPendingImportRecoveries: (value: PendingImportTransaction[]) => void;
  setProjectDiagnostics: (value: ValidationIssue[]) => void;
  setProjectPromptMarkdown: (value: string | null, missing?: boolean) => void;
  setProjectPromptPolicy: (value: ProjectPromptPolicy | null) => void;
  setRuntimeDiagnostics: (value: ValidationIssue[]) => void;
  setRuntimeRefreshSnapshot: (value: DesktopRuntimeRefreshSnapshot | null) => void;
  setStatistics: (value: DesktopStatistics | null) => void;
  setTodoGroups: (value: DesktopTodoGroups | null) => void;
};

export function useDesktopProjectSnapshot({
  captureErrorClear,
  planweaveHome,
  selectedCanvasId,
  selectedProject,
  setExecutionPlan,
  setGraph,
  setGraphDiagnostics,
  setLayout,
  setPendingImportRecoveries,
  setProjectDiagnostics,
  setProjectPromptMarkdown,
  setProjectPromptPolicy,
  setRuntimeDiagnostics,
  setRuntimeRefreshSnapshot,
  setStatistics,
  setTodoGroups
}: UseDesktopProjectSnapshotArgs) {
  const currentCanvasRef = useRef<CurrentDesktopCanvasRef & { selection: DesktopSelection }>({
    selection: nextDesktopSelection(null, planweaveHome, null, null),
    canvasId: null,
    hasGraph: false,
    projectRoot: null
  });

  const snapshotDiagnostics = useRef<ValidationIssue[]>([]);
  const layoutRead = useRef(0);
  const layoutCommit = useRef<{ through: number; recheck: () => Promise<void> } | null>(null);

  const lifecycle = useRef({
    mounted: true,
    navigation: 0,
    load: 0,
    graph: 0,
    derived: 0,
    layout: 0,
    prompt: 0,
    promptPolicy: 0,
    runtime: 0,
    autoRun: 0,
    diagnostics: 0,
    projects: 0
  });
  const pendingProjectOpen = useRef<{ settled: Promise<void>; finish: () => void } | null>(null);
  const getPendingProjectOpen = useCallback(() => pendingProjectOpen.current?.settled, []);
  const captureProjectNavigation = useCallback((): DesktopSelectionReceipt => {
    const navigation = lifecycle.current.navigation;
    return {
      isCurrent: () => lifecycle.current.mounted && lifecycle.current.navigation === navigation
    };
  }, []);
  const invalidateProjectNavigation = useCallback(() => {
    lifecycle.current.navigation += 1;
    pendingProjectOpen.current?.finish();
  }, []);
  const beginProjectNavigation = useCallback(() => {
    invalidateProjectNavigation();
    return captureProjectNavigation();
  }, [captureProjectNavigation, invalidateProjectNavigation]);
  const beginProjectOpen = useCallback(() => {
    const navigation = beginProjectNavigation();
    let resolve!: () => void;
    const settled = new Promise<void>((complete) => {
      resolve = complete;
    });
    const finish = () => {
      if (pendingProjectOpen.current?.settled === settled) pendingProjectOpen.current = null;
      resolve();
    };
    pendingProjectOpen.current = { settled, finish };
    return { ...navigation, finish };
  }, [beginProjectNavigation]);
  const selectCanvas = useCallback(
    (
      project: ProjectIdentity | null,
      canvasId: string | null,
      preserveNavigation = false,
      renew = false,
      home = currentCanvasRef.current.selection.home
    ) => {
      const current = currentCanvasRef.current;
      const selection = nextDesktopSelection(current.selection, home, project, canvasId, renew);
      if (selection === current.selection) return;
      layoutCommit.current = null;
      if (!preserveNavigation) invalidateProjectNavigation();
      currentCanvasRef.current = {
        selection,
        projectRoot: project?.rootPath ?? null,
        canvasId,
        hasGraph:
          selection.project === current.selection.project &&
          canvasId === current.canvasId &&
          current.hasGraph
      };
    },
    [invalidateProjectNavigation]
  );
  useLayoutEffect(() => {
    lifecycle.current.mounted = true;
    return () => {
      lifecycle.current.mounted = false;
      selectCanvas(null, null, false, true);
    };
  }, [selectCanvas]);
  useLayoutEffect(() => {
    selectCanvas(selectedProject, selectedCanvasId, false, false, planweaveHome);
  }, [selectedCanvasId, selectedProject, planweaveHome, selectCanvas]);

  const captureProjectSelection = useCallback(
    (category?: "projects"): DesktopSelectionReceipt & { selection: DesktopSelection } => {
      const selection = currentCanvasRef.current.selection;
      const sequence = category ? ++lifecycle.current[category] : null;
      const initialRead = layoutRead.current;
      const isCurrent = () =>
        lifecycle.current.mounted &&
        currentCanvasRef.current.selection === selection &&
        (!category || lifecycle.current[category] === sequence);
      return {
        selection,
        isCurrent,
        async layoutPublication(saved, latest, reportError) {
          if (!isCurrent()) return;
          const { project, canvasId } = selection;
          const recheck = async (settling = false) => {
            if (!bridge || !project || !isCurrent()) return;
            const read = ++layoutRead.current;
            const request = lifecycle.current.layout;
            const current = () =>
              latest() &&
              isCurrent() &&
              request === lifecycle.current.layout &&
              layoutCommit.current?.recheck === recheck &&
              read === layoutRead.current;
            try {
              const snapshot = await bridge.getDesktopProjectSnapshot(
                { projectRoot: project.rootPath, canvasId },
                project
              );
              if (!current()) return;
              if (!snapshot.layout)
                throw Error(
                  snapshot.errors.join("\n") || "The current canvas snapshot has no layout."
                );
              setLayout(snapshot.layout.layoutBase ?? snapshot.layout);
              if (settling && saved) reportError(null);
            } catch (caught) {
              if (current()) reportError(caught instanceof Error ? caught.message : String(caught));
            }
          };
          layoutCommit.current = { through: lifecycle.current.graph, recheck };
          if (!latest()) return;
          if (saved && initialRead === layoutRead.current) {
            setLayout(saved);
            reportError(null);
          } else await recheck(true);
        }
      };
    },
    [setLayout]
  );
  const beginSelectionIntent = useCallback(
    (project: ProjectIdentity, canvasId: string | null, preserveNavigation = false) => {
      selectCanvas(project, canvasId, preserveNavigation, true);
      return captureProjectSelection();
    },
    [captureProjectSelection, selectCanvas]
  );

  const renderedSelection = currentCanvasRef.current.selection;
  const isRenderedSelectionCurrent = useCallback(
    () => lifecycle.current.mounted && currentCanvasRef.current.selection === renderedSelection,
    [renderedSelection]
  );
  const beginProjectRequest = useCallback(
    (
      canvas: { projectRoot: string; canvasId?: string | null },
      category:
        | "load"
        | "graph"
        | "derived"
        | "layout"
        | "prompt"
        | "promptPolicy"
        | "runtime"
        | "diagnostics"
        | "autoRun"
    ) => {
      const selection = currentCanvasRef.current.selection;
      const targetsCurrentCanvas =
        lifecycle.current.mounted &&
        currentCanvasRef.current.projectRoot === canvas.projectRoot &&
        currentCanvasRef.current.canvasId === canvas.canvasId;
      const sequence = targetsCurrentCanvas
        ? ++lifecycle.current[category]
        : lifecycle.current[category];
      if (targetsCurrentCanvas && category === "graph") lifecycle.current.diagnostics += 1;
      if (targetsCurrentCanvas && (category === "load" || category === "runtime")) {
        lifecycle.current.autoRun += 1;
      }
      const autoRunSequence = lifecycle.current.autoRun;
      const graphSequence = lifecycle.current.graph;
      const isSelectionCurrent = () =>
        targetsCurrentCanvas &&
        lifecycle.current.mounted &&
        currentCanvasRef.current.selection === selection;
      return {
        graphSequence,
        isSelectionCurrent,
        isAutoRunCurrent: () =>
          isSelectionCurrent() && lifecycle.current.autoRun === autoRunSequence,
        isGraphCurrent: () => isSelectionCurrent() && lifecycle.current.graph === graphSequence,
        isCurrent: () => isSelectionCurrent() && lifecycle.current[category] === sequence
      };
    },
    []
  );

  const beginSnapshotRequest = useCallback(
    (
      canvas: { projectRoot: string; canvasId?: string | null },
      options: ApplyDesktopProjectSnapshotOptions,
      includePromptMarkdown = options.includePrompt
    ) => {
      const graph = beginProjectRequest(canvas, "graph");
      const derived = beginProjectRequest(canvas, "derived");
      const layout = options.includeLayout ? beginProjectRequest(canvas, "layout") : null;
      const prompt = includePromptMarkdown ? beginProjectRequest(canvas, "prompt") : null;
      const promptPolicy = options.includePrompt
        ? beginProjectRequest(canvas, "promptPolicy")
        : null;
      return {
        graph,
        isCurrent: () =>
          graph.isCurrent() ||
          derived.isCurrent() ||
          Boolean(layout?.isCurrent()) ||
          Boolean(prompt?.isCurrent()) ||
          Boolean(promptPolicy?.isCurrent()),
        writeScope: () => ({
          graph: graph.isCurrent(),
          derived: derived.isCurrent(),
          layout: Boolean(layout?.isCurrent()),
          prompt: Boolean(prompt?.isCurrent()),
          promptPolicy: Boolean(promptPolicy?.isCurrent())
        })
      };
    },
    [beginProjectRequest]
  );

  const retirePromptError = useRef<(() => void) | null>(null);
  const reportProjectReadErrors = useCallback(
    (
      failures: ProjectReadFailure[],
      report: (message: string) => void,
      throwOnErrors?: boolean
    ) => {
      if (!failures.length) return;
      const message = failures.map((issue) => issue.message).join("\n");
      if (captureErrorClear && failures.some((issue) => issue.prompt)) {
        const remaining = failures
          .filter((issue) => !issue.prompt)
          .map((issue) => issue.message)
          .join("\n");
        captureErrorClear()(
          () => report(message),
          (replace) => {
            retirePromptError.current = () => replace(remaining || null);
          }
        );
      } else report(message);
      if (throwOnErrors) throw new Error(message);
    },
    [captureErrorClear]
  );

  const publishProjectPrompt = useCallback(
    (value: string | null, missing = false) => {
      setProjectPromptMarkdown(value, missing);
      if (value === null) return;
      const remaining = snapshotDiagnostics.current.filter(
        (issue) => snapshotDiagnosticDomain(issue) !== "prompt"
      );
      if (remaining.length !== snapshotDiagnostics.current.length) {
        snapshotDiagnostics.current = remaining;
        setProjectDiagnostics(remaining);
      }
      retirePromptError.current?.();
      retirePromptError.current = null;
    },
    [setProjectDiagnostics, setProjectPromptMarkdown]
  );

  const clearProjectState = useCallback(() => {
    retirePromptError.current = null;
    snapshotDiagnostics.current = [];
    currentCanvasRef.current.hasGraph = false;
    setGraph(null, 0);
    setLayout(null);
    setTodoGroups(null);
    setExecutionPlan(null);
    setStatistics(null);
    setProjectDiagnostics([]);
    setGraphDiagnostics([]);
    setRuntimeDiagnostics([]);
    setRuntimeRefreshSnapshot(null);
    setProjectPromptMarkdown(null);
    setProjectPromptPolicy(null);
    setPendingImportRecoveries([]);
  }, [
    setExecutionPlan,
    setGraph,
    setGraphDiagnostics,
    setLayout,
    setPendingImportRecoveries,
    setProjectDiagnostics,
    setProjectPromptMarkdown,
    setProjectPromptPolicy,
    setRuntimeDiagnostics,
    setRuntimeRefreshSnapshot,
    setStatistics,
    setTodoGroups
  ]);

  const applyDesktopGraph = useCallback(
    (value: DesktopGraphViewModel | null, readSequence: number) => {
      currentCanvasRef.current.hasGraph = value !== null;
      setGraph(value, readSequence);
      setGraphDiagnostics([]);
      if (
        snapshotDiagnostics.current.some((issue) => snapshotDiagnosticDomain(issue) === "graph")
      ) {
        snapshotDiagnostics.current = snapshotDiagnostics.current.filter(
          (issue) => snapshotDiagnosticDomain(issue) !== "graph"
        );
        setProjectDiagnostics(snapshotDiagnostics.current);
      }
    },
    [setGraph, setGraphDiagnostics, setProjectDiagnostics]
  );

  const applyDesktopProjectSnapshot = useCallback(
    (
      snapshot: Awaited<ReturnType<DesktopBridgeApi["getDesktopProjectSnapshot"]>>,
      graphReadSequence: number,
      getScope: () => SnapshotWriteScope
    ) => {
      const scope = getScope();
      if (scope.prompt)
        publishProjectPrompt(snapshot.projectPromptMarkdown, snapshot.projectPromptMissing);
      if (scope.promptPolicy) setProjectPromptPolicy(snapshot.projectPromptPolicy);
      if (scope.graph) {
        applyDesktopGraph(snapshot.graph, graphReadSequence);
      }
      const commit = layoutCommit.current;
      const staleLayout = commit && graphReadSequence <= commit.through;
      if (scope.layout) {
        if (staleLayout) void commit.recheck();
        else {
          layoutRead.current++;
          setLayout(snapshot.layout?.layoutBase ?? snapshot.layout);
        }
      }
      if (scope.derived) {
        setTodoGroups(snapshot.todoGroups);
        setExecutionPlan(snapshot.executionPlan);
        setStatistics(snapshot.statistics);
        setPendingImportRecoveries(snapshot.pendingImportRecoveries);
      }
      return () => {
        const currentScope = getScope();
        if (staleLayout) currentScope.layout = false;
        if (!Object.values(currentScope).some(Boolean)) return [];
        if (snapshot.errors.length !== snapshot.diagnostics.length) {
          throw new Error("Desktop snapshot errors and diagnostics must have matching entries.");
        }
        const diagnostics = snapshot.diagnostics.filter(
          (issue) => currentScope[snapshotDiagnosticDomain(issue)]
        );
        const nextDiagnostics = [
          ...snapshotDiagnostics.current.filter(
            (issue) => !currentScope[snapshotDiagnosticDomain(issue)]
          ),
          ...diagnostics
        ];
        if (
          nextDiagnostics.length !== snapshotDiagnostics.current.length ||
          nextDiagnostics.some((issue, index) => issue !== snapshotDiagnostics.current[index])
        ) {
          snapshotDiagnostics.current = nextDiagnostics;
          setProjectDiagnostics(nextDiagnostics);
        }
        return snapshot.errors.flatMap((message, index) => {
          const issue = snapshot.diagnostics[index]!;
          const domain = snapshotDiagnosticDomain(issue);
          return currentScope[domain] && !isDesktopPerformanceDiagnostic(issue)
            ? [{ message, prompt: domain === "prompt" }]
            : [];
        });
      };
    },
    [
      setExecutionPlan,
      applyDesktopGraph,
      setLayout,
      setPendingImportRecoveries,
      setProjectDiagnostics,
      publishProjectPrompt,
      setProjectPromptPolicy,
      setStatistics,
      setTodoGroups
    ]
  );

  const applyRuntimeRefreshSnapshot = useCallback(
    (snapshot: DesktopRuntimeRefreshSnapshot) => {
      setRuntimeDiagnostics(snapshot.diagnostics);
      setRuntimeRefreshSnapshot(snapshot);
      return snapshot.errors.filter((_, index) => {
        const diagnostic = snapshot.diagnostics[index];
        return !diagnostic || !isDesktopPerformanceDiagnostic(diagnostic);
      });
    },
    [setRuntimeDiagnostics, setRuntimeRefreshSnapshot]
  );

  const refreshDesktopGraphDiagnostics = useCallback(
    async (
      canvasRef: { projectRoot: string; canvasId?: string | null },
      isOwnerCurrent: () => boolean
    ) => {
      if (!bridge || !isOwnerCurrent()) return false;
      const request = beginProjectRequest(canvasRef, "diagnostics");
      try {
        const diagnostics = await bridge.getDesktopGraphDiagnostics(canvasRef);
        if (!request.isCurrent() || !isOwnerCurrent()) return false;
        setGraphDiagnostics(diagnostics.diagnostics);
        return true;
      } catch (caught) {
        if (!request.isCurrent() || !isOwnerCurrent()) return false;
        throw caught;
      }
    },
    [beginProjectRequest, setGraphDiagnostics]
  );

  return {
    beginProjectNavigation,
    beginProjectOpen,
    isRenderedSelectionCurrent,
    captureProjectNavigation,
    getPendingProjectOpen,
    beginSelectionIntent,
    captureProjectSelection,
    beginProjectRequest,
    beginSnapshotRequest,
    selectCanvas,
    publishProjectPrompt,
    reportProjectReadErrors,
    applyDesktopProjectSnapshot,
    applyDesktopGraph,
    applyRuntimeRefreshSnapshot,
    clearProjectState,
    currentCanvasRef,
    refreshDesktopGraphDiagnostics
  };
}
