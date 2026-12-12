import {
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction
} from "react";
import type {
  DesktopGraphViewModel,
  DesktopPackageFileChangeEvent,
  DesktopProjectSnapshot,
  DesktopProjectSummary,
  ValidationIssue,
  ProjectPromptPolicy
} from "@planweave-ai/runtime";
import { useDesktopPromptWrites } from "./useDesktopPromptWrites";
import { bridge, desktopCanvasReference } from "../bridge";
import { beginDesktopWatchRegistration } from "../desktopWatchRegistration";
import type { createTranslator } from "../i18n";
import type { DesktopSettingsUpdate } from "../types";
import {
  captureDesktopErrorPublisher,
  type CaptureDesktopErrorClear
} from "./useDesktopErrorState";
import type { PendingCanvasWrite } from "./useDesktopProject";
import {
  findManagedRenameProject,
  sameProjectInstance,
  projectInstanceIdentity
} from "@planweave-ai/runtime/browser";
import {
  captureManagedRenameDirectory,
  readRenameStage,
  withManagedRelocation
} from "./projectRenameIdentity";
import type {
  ApplyDesktopProjectSnapshotOptions,
  CurrentDesktopCanvasRef,
  ProjectReadFailure,
  DesktopSelectionReceipt,
  useDesktopProjectSnapshot
} from "./useDesktopProjectSnapshot";

import {
  readProjectForOpen,
  readProjectActiveCanvas,
  resolveProjectCanvasId,
  type CaptureRenameCatalog
} from "./projectActiveCanvas";
import { retryProjectCatalog, useProjectCatalogReader } from "./useProjectCatalogReader";
import { readWatchedProjectSnapshot } from "./readWatchedProjectSnapshot";
import { requireDesktopSnapshotGraph } from "./useDesktopProjectSnapshot";

export type DesktopGraphRefreshOptions = {
  isOwnerCurrent?: () => boolean;
  onReadStarted?: (readSequence: number) => void;
};

type SnapshotState = ReturnType<typeof useDesktopProjectSnapshot>;

type UseDesktopProjectLoaderArgs = {
  catalogPublication: MutableRefObject<number>;
  captureRenameCatalog: CaptureRenameCatalog;
  publishProjectCatalog: (items: DesktopProjectSummary[]) => void;
  promptPublication: MutableRefObject<number>;
  planweaveHome: string;
  beginProjectSelection: (
    project: DesktopProjectSummary,
    canvasId: string | null,
    preserveError?: boolean
  ) => DesktopSelectionReceipt & { finishLoading: () => void };
  beginProjectNavigation: SnapshotState["beginProjectNavigation"];
  captureErrorClear?: CaptureDesktopErrorClear;
  captureProjectNavigation: () => DesktopSelectionReceipt;
  captureProjectSelection: SnapshotState["captureProjectSelection"];

  beginProjectRequest: SnapshotState["beginProjectRequest"];
  autoSelectInitialProject: boolean;
  beginSnapshotRequest: SnapshotState["beginSnapshotRequest"];
  reportProjectReadErrors: SnapshotState["reportProjectReadErrors"];
  applyDesktopProjectSnapshot: SnapshotState["applyDesktopProjectSnapshot"];
  clearProjectSelection: () => void;
  currentCanvasRef: MutableRefObject<CurrentDesktopCanvasRef>;
  getRenameRecovery: (
    project: DesktopProjectSummary,
    catalog: DesktopProjectSummary[]
  ) => { project: DesktopProjectSummary | null; accept?: () => boolean } | null;
  getPendingCanvasWrites: (workspaceRoot: string) => readonly PendingCanvasWrite[];
  getPendingProjectOpen: () => Promise<void> | undefined;
  initialProjectPath: string;
  isSelectionLoading: () => boolean;
  refreshDesktopGraphDiagnostics: (
    canvasRef: {
      projectRoot: string;
      canvasId?: string | null;
    },
    isOwnerCurrent: () => boolean
  ) => Promise<boolean>;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
  setExpandedProjectId: Dispatch<SetStateAction<string | null>>;
  setGraph: (value: DesktopGraphViewModel | null, readSequence: number) => void;
  setGraphDiagnostics: (value: ValidationIssue[]) => void;
  setProjectLoading: (value: boolean) => void;
  setProjectPromptMarkdown: (value: string | null) => void;
  setProjectPromptPolicy: (value: ProjectPromptPolicy | null) => void;
  isRenderedSelectionCurrent: () => boolean;
  setProjects: Dispatch<SetStateAction<DesktopProjectSummary[]>>;
  setSelectedCanvasId: Dispatch<SetStateAction<string | null>>;
  setSelectedProject: (value: DesktopProjectSummary | null) => void;
  settingsHydrated: boolean;
  t: ReturnType<typeof createTranslator>;
  updateSettings: (update: DesktopSettingsUpdate) => void;
};

function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

export function useDesktopProjectLoader({
  catalogPublication,
  captureRenameCatalog,
  publishProjectCatalog,
  promptPublication,
  planweaveHome,
  beginProjectSelection,
  beginProjectNavigation,
  captureErrorClear,
  captureProjectNavigation,
  captureProjectSelection,
  beginProjectRequest,
  beginSnapshotRequest,
  autoSelectInitialProject,
  reportProjectReadErrors,
  applyDesktopProjectSnapshot,
  clearProjectSelection,
  currentCanvasRef,
  getPendingCanvasWrites,
  getPendingProjectOpen,
  getRenameRecovery,
  initialProjectPath,
  isSelectionLoading,
  refreshDesktopGraphDiagnostics,
  selectedCanvasId,
  selectedProject,
  setError,
  setExpandedProjectId,
  setGraph,
  setGraphDiagnostics,
  setProjectLoading,
  setProjectPromptMarkdown,
  setProjectPromptPolicy,
  isRenderedSelectionCurrent,
  setProjects,
  setSelectedCanvasId,
  setSelectedProject,
  settingsHydrated,
  t,
  updateSettings
}: UseDesktopProjectLoaderArgs) {
  const [promptRead, setPromptRead] = useState<{ isCurrent: () => boolean } | null>(null);
  const beginPromptRead = useCallback((isCurrent: () => boolean) => {
    if (!isCurrent()) return () => undefined;
    const owner = { isCurrent };
    setPromptRead(owner);
    return () => setPromptRead((active) => (active === owner ? null : active));
  }, []);
  const [refreshOwner, setRefreshOwner] = useState<DesktopSelectionReceipt | null>(null);
  const { latestPromptWrite, updateProjectPrompt, updateProjectPromptPolicy } =
    useDesktopPromptWrites({
      beginProjectRequest,
      captureProjectSelection,
      selectedProject,
      selectedCanvasId,
      setProjectPromptMarkdown,
      setProjectPromptPolicy,
      promptPublication,
      captureErrorClear,
      setError
    });
  type PackageWatch = ReturnType<typeof beginDesktopWatchRegistration> & {
    isCurrent: () => boolean;
    fileRevision: number;
    promptRevision: number;
    promptNeedsConfirmation: boolean;
    stopObserving?: () => void;
  };
  const packageWatch = useRef<PackageWatch | null>(null);
  const renameLoadOwner = useRef<{
    selection: DesktopSelectionReceipt;
    project: DesktopProjectSummary;
  } | null>(null);
  const clearedRenameSelection = useRef<DesktopSelectionReceipt | null>(null);
  const clearInvalidRenameSelection = useCallback(() => {
    clearProjectSelection();
    clearedRenameSelection.current = captureProjectSelection();
  }, [captureProjectSelection, clearProjectSelection]);
  const [verifiedPromptWatch, setVerifiedPromptWatch] = useState<PackageWatch | null>(null);
  const confirmWatchedPrompt = useCallback(
    (watch: PackageWatch | null, markdown: string | null) => {
      if (watch?.isActive() && watch === packageWatch.current && watch.isCurrent()) {
        watch.promptNeedsConfirmation = markdown === null;
        setVerifiedPromptWatch(markdown === null ? null : watch);
      }
    },
    []
  );
  const stopPackageWatch = useCallback(() => {
    const registration = packageWatch.current;
    if (!registration) return;
    packageWatch.current = null;
    setVerifiedPromptWatch(null);
    registration.stopObserving?.();
    registration.retire();
    void bridge?.unwatchPackageFiles(registration.reference).catch((caught: unknown) => {
      if (packageWatch.current === null && registration.isCurrent()) setError(errorMessage(caught));
    });
  }, [setError]);
  const stopPackageWatchRef = useRef(stopPackageWatch);
  stopPackageWatchRef.current = stopPackageWatch;
  useLayoutEffect(() => {
    if (packageWatch.current && !packageWatch.current.isCurrent()) stopPackageWatch();
  });
  useLayoutEffect(() => () => stopPackageWatchRef.current(), []);
  const initialProjectsLoaded = useRef(false);
  const initialProjectsHome = useRef(planweaveHome);
  const initialProjectPathRef = useRef<string | null>(null);
  const autoSelectInitialProjectRef = useRef<boolean | null>(null);
  if (settingsHydrated && initialProjectPathRef.current === null) {
    initialProjectPathRef.current = initialProjectPath;
    autoSelectInitialProjectRef.current = autoSelectInitialProject;
  }

  const loadInstance = useCallback<Parameters<typeof withManagedRelocation>[0]>(
    async (
      relocate,
      project,
      requestedCanvasId,
      existingSelection,
      {
        afterProjectRename,
        isOwnerCurrent,
        throwOnErrors,
        reportError: publishError = setError,
        preparedSnapshot
      } = {}
    ) => {
      if (isOwnerCurrent?.() === false) return;
      const api = bridge;
      const canvasId = resolveProjectCanvasId(project, requestedCanvasId);
      const selection = existingSelection ?? beginProjectSelection(project, canvasId);
      if (!selection.isCurrent()) return;
      if (!api) {
        selection.finishLoading();
        return;
      }
      const reportError = captureDesktopErrorPublisher(captureErrorClear, publishError);
      if (afterProjectRename) renameLoadOwner.current = { selection, project };
      const canvasRef = desktopCanvasReference(project, canvasId);
      const loadRequest = beginProjectRequest(canvasRef, "load");
      const isCurrent = () => loadRequest.isCurrent() && isOwnerCurrent?.() !== false;
      const verifyRenameDirectory = afterProjectRename && Boolean(project.managedDirectoryIdentity);
      const request = beginSnapshotRequest(canvasRef, { includeLayout: true, includePrompt: true });
      const errors: ProjectReadFailure[] = [];
      let watch: PackageWatch | null = null;
      const fileRevision = () => watch?.fileRevision ?? 0;
      let promptNeedsVerification = !preparedSnapshot;
      let publishSnapshotDiagnostics: (() => ProjectReadFailure[]) | null = null;
      const applySnapshot = (snapshot: DesktopProjectSnapshot) => {
        const revision = fileRevision();
        const publish = applyDesktopProjectSnapshot(
          snapshot,
          request.graph.graphSequence,
          request.writeScope
        );
        return () => (revision === fileRevision() ? publish() : []);
      };
      const readPrompt = async (
        watch: PackageWatch | null,
        current: () => boolean,
        onError: (message: string) => void
      ) => {
        if (!current()) return;
        try {
          const markdown = await api.readProjectPrompt(
            project.rootPath,
            projectInstanceIdentity(project)
          );
          if (current()) {
            setProjectPromptMarkdown(markdown);
            confirmWatchedPrompt(watch, markdown);
          }
        } catch (caught) {
          if (current()) {
            setProjectPromptMarkdown(null);
            confirmWatchedPrompt(watch, null);
            onError(errorMessage(caught));
          }
        }
      };
      const verifyAfterWrite = (registration: PackageWatch) => {
        const revision = registration.promptRevision;
        const write = latestPromptWrite.current;
        const current = () =>
          isCurrent() &&
          registration.promptRevision === revision &&
          packageWatch.current === registration &&
          Boolean(write?.isCurrent());
        if (write && current())
          void write.stored.then((stored) => {
            if (!stored || !current()) return;
            const finishPromptRead = beginPromptRead(current);
            return readPrompt(registration, current, (message) =>
              reportProjectReadErrors([{ message, prompt: true }], reportError)
            ).finally(finishPromptRead);
          });
      };
      const refreshPrompt = async (revision: number, registration: PackageWatch | null = null) => {
        await readPrompt(
          registration,
          () => isCurrent() && request.writeScope().prompt && fileRevision() === revision,
          (message) => errors.push({ message, prompt: true })
        );
        if (registration && !request.writeScope().prompt) verifyAfterWrite(registration);
      };
      const refreshDiagnostics = (revision: number) =>
        refreshDesktopGraphDiagnostics(
          canvasRef,
          () => isCurrent() && request.graph.isCurrent() && revision === fileRevision()
        );
      const reportRelocationError = captureDesktopErrorPublisher(captureErrorClear, setError);
      const confirmRenameDirectory = captureManagedRenameDirectory(
        project,
        api,
        isCurrent,
        getPendingProjectOpen,
        captureProjectNavigation,
        captureRenameCatalog,
        (owner) => {
          stopPackageWatch();
          if (!owner) return clearInvalidRenameSelection();
          relocate(() => [
            owner,
            owner.activeCanvasId,
            beginProjectSelection(owner, owner.activeCanvasId, true),
            { afterProjectRename: true, reportError: reportRelocationError }
          ]);
        }
      );
      const finishPromptRead = beginPromptRead(() => isCurrent() && request.writeScope().prompt);
      try {
        try {
          const initial =
            preparedSnapshot ??
            (await readRenameStage(
              () => api.getDesktopProjectSnapshot(canvasRef, projectInstanceIdentity(project)),
              verifyRenameDirectory ? confirmRenameDirectory : undefined
            ));
          if (!initial || !isCurrent()) return;
          const deferSnapshot = verifyRenameDirectory && initial.graph && canvasId !== null;
          if (!deferSnapshot && request.isCurrent())
            publishSnapshotDiagnostics = applySnapshot(initial);
          if (initial.graph && canvasId !== null) {
            if (!deferSnapshot && !preparedSnapshot && request.graph.isCurrent())
              await refreshDiagnostics(fileRevision());
            if (!isCurrent()) return;
            stopPackageWatch();
            const observe = (event: DesktopPackageFileChangeEvent) => {
              if (
                packageWatch.current !== registration ||
                event.registrationId !== registration.reference.registrationId ||
                event.projectRoot !== project.rootPath ||
                event.workspaceRoot !== project.workspaceRoot ||
                event.canvasId !== canvasId ||
                !registration.isCurrent()
              )
                return;
              registration.fileRevision += 1;
              if (event.paths.includes("policy/project-prompt.md")) {
                registration.promptRevision += 1;
                registration.promptNeedsConfirmation = true;
                setVerifiedPromptWatch(null);
              }
            };
            const registration: PackageWatch = {
              ...beginDesktopWatchRegistration(project, canvasId, {
                isCurrent: loadRequest.isSelectionCurrent,
                observe
              }),
              fileRevision: 0,
              promptRevision: 0,
              promptNeedsConfirmation: false,
              isCurrent: loadRequest.isSelectionCurrent
            };
            watch = registration;
            packageWatch.current = registration;
            let nativeRegistered = false;
            try {
              registration.stopObserving = api.onPackageFileChanged(observe);
              await api.watchPackageFiles(registration.reference);
              nativeRegistered = true;
              if (packageWatch.current !== registration || !registration.establish()) {
                await api.unwatchPackageFiles(registration.reference);
                if (deferSnapshot) await confirmRenameDirectory();
                return;
              }
              if (deferSnapshot && !(await confirmRenameDirectory())) {
                if (packageWatch.current === registration) stopPackageWatch();
                return;
              }
              if (!deferSnapshot) registration.activate();
            } catch (caught) {
              if (packageWatch.current === registration) {
                if (nativeRegistered || deferSnapshot) stopPackageWatch();
                else {
                  packageWatch.current = null;
                  registration.stopObserving?.();
                  registration.retire();
                }
              }
              if (deferSnapshot && !nativeRegistered && !(await confirmRenameDirectory())) return;
              throw caught;
            }
            const latest = await readWatchedProjectSnapshot(
              api,
              project,
              canvasRef,
              preparedSnapshot || deferSnapshot ? undefined : initial.graph.packageFingerprint,
              fileRevision,
              () => isCurrent() && request.isCurrent(),
              (revision) => refreshPrompt(revision, registration),
              deferSnapshot ? confirmRenameDirectory : undefined
            );
            if (!isCurrent()) return;
            if (latest && latest.revision === fileRevision() && request.isCurrent()) {
              if (request.graph.isCurrent()) requireDesktopSnapshotGraph(latest.snapshot);
              if (deferSnapshot) {
                registration.activate();
              }
              publishSnapshotDiagnostics = applySnapshot(latest.snapshot);
              if (request.writeScope().prompt)
                confirmWatchedPrompt(registration, latest.snapshot.projectPromptMarkdown);
              else verifyAfterWrite(registration);
              promptNeedsVerification = false;
              finishPromptRead();
              if (request.graph.isCurrent()) await refreshDiagnostics(fileRevision());
            }
          } else if (!preparedSnapshot) {
            await refreshPrompt(fileRevision());
          }
        } catch (caught) {
          if (!isCurrent()) return;
          const uncheckedPrompt = promptNeedsVerification && request.writeScope().prompt;
          if (!request.graph.isCurrent() && !uncheckedPrompt) return;
          if (uncheckedPrompt) {
            setProjectPromptMarkdown(null);
            confirmWatchedPrompt(watch, null);
          }
          errors.push({ message: errorMessage(caught) });
        }
        if (!isCurrent()) return;
        if (publishSnapshotDiagnostics) errors.push(...publishSnapshotDiagnostics());
        if (request.isCurrent()) reportProjectReadErrors(errors, reportError, throwOnErrors);
        updateSettings({ runtimePath: project.workspaceRoot });
      } finally {
        if (watch && !watch.isActive() && watch === packageWatch.current) stopPackageWatch();
        if (
          renameLoadOwner.current?.selection === selection &&
          (!selection.isCurrent() || canvasId === null || (watch?.isActive() && watch.isCurrent()))
        )
          renameLoadOwner.current = null;
        finishPromptRead();
        if (loadRequest.isCurrent()) selection.finishLoading();
      }
    },
    [
      reportProjectReadErrors,
      applyDesktopProjectSnapshot,
      beginPromptRead,
      beginProjectRequest,
      beginProjectSelection,
      beginSnapshotRequest,
      captureProjectNavigation,
      clearInvalidRenameSelection,
      confirmWatchedPrompt,
      getPendingProjectOpen,
      captureErrorClear,
      latestPromptWrite,
      captureRenameCatalog,
      refreshDesktopGraphDiagnostics,
      setError,
      setProjectPromptMarkdown,
      stopPackageWatch,
      updateSettings
    ]
  );

  const loadProject = useMemo(() => withManagedRelocation(loadInstance), [loadInstance]);
  const readProjectCatalog = useProjectCatalogReader(catalogPublication);

  useEffect(() => {
    if (initialProjectsHome.current !== planweaveHome) {
      initialProjectsHome.current = planweaveHome;
      initialProjectsLoaded.current = false;
    }
    if (!settingsHydrated || initialProjectsLoaded.current) {
      return;
    }
    if (!bridge) {
      setProjectLoading(false);
      return;
    }
    let cancelled = false;
    const request = captureProjectSelection("projects");
    const reportError = captureDesktopErrorPublisher(captureErrorClear, setError);
    void readProjectCatalog(
      bridge,
      () => !cancelled && request.isCurrent(),
      (items) => {
        publishProjectCatalog(items);
        if (autoSelectInitialProjectRef.current === false) {
          setProjectLoading(false);
          return;
        }
        const persistedProject = items.find(
          (item) => item.workspaceRoot === initialProjectPathRef.current
        );
        const initialProject = persistedProject ?? items[0];
        if (initialProject) {
          void loadProject(initialProject);
          return;
        }
        setProjectLoading(false);
      }
    )
      .catch((caught: unknown) => {
        if (cancelled || !request.isCurrent()) return;
        setProjectLoading(false);
        reportError(errorMessage(caught));
      })
      .finally(() => {
        if (!cancelled) initialProjectsLoaded.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, [
    captureProjectSelection,
    captureErrorClear,
    loadProject,
    planweaveHome,
    readProjectCatalog,
    setError,
    setProjectLoading,
    publishProjectCatalog,
    settingsHydrated
  ]);

  const refreshGraph = useCallback(
    async ({ isOwnerCurrent, onReadStarted }: DesktopGraphRefreshOptions = {}) => {
      if (
        !bridge ||
        !selectedProject ||
        selectedCanvasId === null ||
        !isRenderedSelectionCurrent() ||
        isOwnerCurrent?.() === false
      )
        return;
      const canvasRef = desktopCanvasReference(selectedProject, selectedCanvasId);
      const request = beginProjectRequest(canvasRef, "graph");
      const isCurrent = () => request.isCurrent() && isOwnerCurrent?.() !== false;
      if (!isCurrent()) return;
      onReadStarted?.(request.graphSequence);
      try {
        const nextGraph = await bridge.getGraphViewModel(canvasRef);
        if (!isCurrent()) return;
        setGraph(nextGraph, request.graphSequence);
        setGraphDiagnostics([]);
        await refreshDesktopGraphDiagnostics(canvasRef, isCurrent);
      } catch (caught) {
        if (isCurrent()) throw caught;
      }
    },
    [
      beginProjectRequest,
      isRenderedSelectionCurrent,
      refreshDesktopGraphDiagnostics,
      selectedCanvasId,
      selectedProject,
      setGraph,
      setGraphDiagnostics
    ]
  );

  const refreshProjectDerivedState = useCallback(
    async (options: ApplyDesktopProjectSnapshotOptions = {}) => {
      if (
        !bridge ||
        !selectedProject ||
        selectedCanvasId === null ||
        !isRenderedSelectionCurrent() ||
        options.isOwnerCurrent?.() === false
      )
        return;
      const canvasRef = desktopCanvasReference(selectedProject, selectedCanvasId);
      const reportError =
        options.reportError ?? captureDesktopErrorPublisher(captureErrorClear, setError);
      const watch = packageWatch.current?.isActive() ? packageWatch.current : null;
      const request = beginSnapshotRequest(
        canvasRef,
        options,
        options.includePrompt || (options.requireGraph && watch?.promptNeedsConfirmation)
      );
      const assertCurrent = () => {
        if (request.isCurrent() && options.isOwnerCurrent?.() !== false) return true;
        if (options.requireCurrentCanvas) throw new Error("project_canvas_changed_during_refresh");
        return false;
      };
      if (!assertCurrent()) return;
      const revision = watch?.promptRevision;
      const writeScope = () => {
        const scope = request.writeScope();
        return { ...scope, prompt: scope.prompt && revision === watch?.promptRevision };
      };
      let promptPublished = false;
      try {
        const finishPromptRead = beginPromptRead(
          () => options.isOwnerCurrent?.() !== false && writeScope().prompt
        );
        const snapshot = await bridge
          .getDesktopProjectSnapshot(canvasRef, projectInstanceIdentity(selectedProject))
          .finally(finishPromptRead);
        if (!assertCurrent()) return;
        if (options.requireGraph) requireDesktopSnapshotGraph(snapshot);
        const publishSnapshotDiagnostics = applyDesktopProjectSnapshot(
          snapshot,
          request.graph.graphSequence,
          writeScope
        );
        if (writeScope().prompt) {
          confirmWatchedPrompt(watch, snapshot.projectPromptMarkdown);
          promptPublished = true;
        }
        if (snapshot.graph && request.graph.isCurrent()) {
          await refreshDesktopGraphDiagnostics(
            canvasRef,
            () => request.graph.isCurrent() && options.isOwnerCurrent?.() !== false
          );
          if (!assertCurrent()) return;
        }
        reportProjectReadErrors(publishSnapshotDiagnostics(), reportError, options.throwOnErrors);
      } catch (caught) {
        if (!promptPublished && options.isOwnerCurrent?.() !== false && writeScope().prompt)
          confirmWatchedPrompt(watch, null);
        if (request.isCurrent() || options.requireCurrentCanvas) throw caught;
      }
    },
    [
      reportProjectReadErrors,
      applyDesktopProjectSnapshot,
      beginPromptRead,
      beginSnapshotRequest,
      confirmWatchedPrompt,
      captureErrorClear,
      isRenderedSelectionCurrent,
      refreshDesktopGraphDiagnostics,
      selectedCanvasId,
      selectedProject,
      setError
    ]
  );

  const refreshGraphAndLayout = useCallback(async () => {
    await refreshProjectDerivedState({ includeLayout: true });
  }, [refreshProjectDerivedState]);

  const refreshProjectSummary = useCallback(
    async (projectRoot: string, canvasId?: string | null) => {
      if (!bridge || !isRenderedSelectionCurrent()) return null;
      const navigation = captureProjectNavigation();
      const request = captureProjectSelection("projects");
      return (
        (await readProjectCatalog(bridge, request.isCurrent, (nextProjects) => {
          publishProjectCatalog(nextProjects);
          const project = nextProjects.find((item) => item.rootPath === projectRoot) ?? null;
          if (
            project &&
            navigation.isCurrent() &&
            currentCanvasRef.current.projectRoot === projectRoot
          ) {
            setSelectedProject(project);
            if (canvasId !== undefined) setSelectedCanvasId(canvasId);
          }
          return project;
        })) ?? null
      );
    },
    [
      captureProjectSelection,
      isRenderedSelectionCurrent,
      captureProjectNavigation,
      currentCanvasRef,
      readProjectCatalog,
      publishProjectCatalog,
      setSelectedCanvasId,
      setSelectedProject
    ]
  );

  const refreshProjects = useCallback(
    async (refreshOptions?: {
      afterProjectRename?: boolean;
      managedRenameRecovery?: {
        original: DesktopProjectSummary;
        target: DesktopProjectSummary;
        defer: () => void;
      };
      selectProjectId?: string;
      selectCanvasId?: string;
      isCurrent?: () => boolean;
      throwOnErrors?: boolean;
      updateError?: (message: string | null) => void;
    }) => {
      const options = refreshOptions ?? {};
      const api = bridge;
      if (!api || (options.isCurrent && !options.isCurrent())) {
        return false;
      }
      const renameAtStart = refreshOptions === undefined ? renameLoadOwner.current : null;
      const { updateError } = options;
      const publishIfCurrent = updateError ? undefined : captureErrorClear?.("foreground");
      const clearError = updateError ? () => updateError(null) : publishIfCurrent;
      const reportError =
        updateError ??
        (publishIfCurrent
          ? (message: string) => publishIfCurrent(() => setError(message))
          : setError);
      const navigation = captureProjectNavigation();
      let request = captureProjectSelection("projects");
      let loadOwner: DesktopSelectionReceipt | null = null;
      const isCurrent = () => (loadOwner ?? request).isCurrent() && options.isCurrent?.() !== false;
      const mayAdoptSelection = () => isCurrent() && navigation.isCurrent();
      const owner = request;
      setRefreshOwner(owner);
      const publishCatalog = async (
        nextProjects: DesktopProjectSummary[],
        isCatalogCurrent: () => boolean
      ): Promise<boolean | typeof retryProjectCatalog> => {
        const { projectRoot, canvasId, hasGraph } = currentCanvasRef.current;
        const reloadsRenamedProject = renameAtStart?.selection.isCurrent() === true;
        const selectedAtRoot = selectedProject?.rootPath === projectRoot ? selectedProject : null;
        const recoveringDirectory =
          reloadsRenamedProject && renameAtStart.project.managedDirectoryIdentity
            ? renameAtStart.project
            : null;
        const currentProject = recoveringDirectory
          ? findManagedRenameProject(nextProjects, recoveringDirectory, recoveringDirectory)
          : (nextProjects.find((item) => item.rootPath === projectRoot) ??
            nextProjects.find((item) => item.projectId === selectedAtRoot?.projectId) ??
            null);
        const hasCurrentCanvas = currentProject?.taskCanvases.some(
          (canvas) => canvas.canvasId === canvasId
        );
        const describesSelection =
          projectRoot === null ||
          (currentProject?.rootPath === projectRoot && (canvasId === null || hasCurrentCanvas));
        if (describesSelection) publishProjectCatalog(nextProjects);

        const loadRefreshedProject = async (
          project: DesktopProjectSummary,
          canvasId?: string | null,
          recoversManagedRename = false,
          published = false
        ) => {
          if (!mayAdoptSelection()) return false;
          if (!published && !describesSelection) publishProjectCatalog(nextProjects);
          const targetCanvasId = resolveProjectCanvasId(project, canvasId);
          const selection = beginProjectSelection(project, targetCanvasId, true);
          loadOwner = selection;
          request = captureProjectSelection("projects");
          await loadProject(project, targetCanvasId, selection, {
            afterProjectRename:
              recoversManagedRename ||
              (options.afterProjectRename && project.projectId === options.selectProjectId) ||
              (reloadsRenamedProject && project.rootPath === projectRoot),
            isOwnerCurrent: isCurrent,
            reportError: (message) => {
              if (isCurrent() && request.isCurrent()) reportError(message);
            },
            throwOnErrors: options.throwOnErrors
          });
          if (!isCurrent()) return false;
          clearError?.();
          return true;
        };
        const readRefreshedProject = async (
          project: DesktopProjectSummary,
          accept?: () => boolean,
          recoveringRename = Boolean(accept || recoveringDirectory)
        ): Promise<boolean | typeof retryProjectCatalog> => {
          if (!mayAdoptSelection()) return false;
          const writes = getPendingCanvasWrites(project.workspaceRoot);
          if (writes.length > 0) {
            await Promise.allSettled(writes.map((write) => write.result));
            if (!isCatalogCurrent()) return retryProjectCatalog;
            if (!mayAdoptSelection()) return false;
          }
          let read: Awaited<ReturnType<typeof readProjectActiveCanvas>>;
          try {
            read = await readProjectActiveCanvas(
              api,
              project,
              recoveringRename ? captureRenameCatalog : undefined,
              mayAdoptSelection
            );
          } catch (caught) {
            if (!isCatalogCurrent()) return retryProjectCatalog;
            throw caught;
          }
          if (!isCatalogCurrent() || read.publish?.() === false) return retryProjectCatalog;
          if (!mayAdoptSelection() || accept?.() === false) return false;
          if (!read.project) {
            clearInvalidRenameSelection();
            return true;
          }
          return loadRefreshedProject(
            read.project,
            read.project.activeCanvasId,
            recoveringRename,
            Boolean(read.publish)
          );
        };
        const requestedProject = options.selectProjectId
          ? (nextProjects.find((item) => item.projectId === options.selectProjectId) ?? null)
          : null;
        if (options.managedRenameRecovery) {
          const { original, target } = options.managedRenameRecovery;
          const owner = findManagedRenameProject(nextProjects, original, target);
          if (owner) return await readRefreshedProject(owner, undefined, true);
          if (!describesSelection) publishProjectCatalog(nextProjects);
          return false;
        }
        if (requestedProject) {
          return await loadRefreshedProject(requestedProject, options.selectCanvasId);
        }
        const recovery =
          !refreshOptions && selectedAtRoot
            ? getRenameRecovery(selectedAtRoot, nextProjects)
            : null;
        const pendingOpen =
          recovery?.accept || reloadsRenamedProject ? getPendingProjectOpen() : undefined;
        if (pendingOpen) {
          await pendingOpen;
          if (!isCatalogCurrent()) return retryProjectCatalog;
          if (!isCurrent()) return false;
        }
        const replaced =
          currentProject && selectedAtRoot && !sameProjectInstance(currentProject, selectedAtRoot);
        if (recovery && !recovery.project && (!currentProject || recovery.accept || replaced)) {
          if (!describesSelection) publishProjectCatalog(nextProjects);
          if (mayAdoptSelection() && recovery.accept?.()) clearInvalidRenameSelection();
          return true;
        }
        if (
          selectedAtRoot?.managedDirectoryIdentity &&
          !recovery &&
          (currentProject ? replaced : !refreshOptions)
        ) {
          const owner = findManagedRenameProject(nextProjects, selectedAtRoot, selectedAtRoot);
          if (owner) return await readRefreshedProject(owner, undefined, true);
          if (!describesSelection) publishProjectCatalog(nextProjects);
          if (mayAdoptSelection()) clearInvalidRenameSelection();
          return true;
        }
        if (
          describesSelection &&
          currentProject &&
          hasCurrentCanvas &&
          !replaced &&
          !reloadsRenamedProject &&
          !recovery?.accept &&
          (hasGraph || isSelectionLoading())
        ) {
          setSelectedProject(currentProject);
          setExpandedProjectId((currentExpandedProjectId) =>
            currentExpandedProjectId === selectedProject?.projectId
              ? currentProject.projectId
              : currentExpandedProjectId
          );
          clearError?.();
          return true;
        }
        if (!mayAdoptSelection()) return false;
        const projectToRead = recovery?.project ?? currentProject;
        if (projectToRead) return await readRefreshedProject(projectToRead, recovery?.accept);
        if (!refreshOptions && clearedRenameSelection.current?.isCurrent()) {
          clearError?.();
          return true;
        }
        const nextProject = recoveringDirectory ? null : nextProjects[0];
        if (nextProject) {
          return await loadRefreshedProject(nextProject);
        }
        if (!describesSelection) publishProjectCatalog(nextProjects);
        if (recoveringDirectory) clearInvalidRenameSelection();
        else clearProjectSelection();
        clearError?.();
        return true;
      };
      try {
        return (await readProjectCatalog(api, isCurrent, publishCatalog)) ?? false;
      } catch (caught) {
        if (!isCurrent() || !request.isCurrent() || (!loadOwner && !navigation.isCurrent()))
          return false;
        if (!loadOwner) options.managedRenameRecovery?.defer();
        reportError(errorMessage(caught));
        if (options.throwOnErrors) throw caught;
        return false;
      } finally {
        setRefreshOwner((current) => (current === owner ? null : current));
      }
    },
    [
      beginProjectSelection,
      captureErrorClear,
      captureProjectNavigation,
      captureProjectSelection,
      captureRenameCatalog,
      clearInvalidRenameSelection,
      clearProjectSelection,
      currentCanvasRef,
      getPendingCanvasWrites,
      getPendingProjectOpen,
      getRenameRecovery,
      isSelectionLoading,
      loadProject,
      readProjectCatalog,
      selectedProject,
      setError,
      setExpandedProjectId,
      publishProjectCatalog,
      setSelectedProject
    ]
  );

  const handleOpenProject = useCallback(async () => {
    if (!bridge) {
      setError(t("openProjectBridgeUnavailable"));
      return false;
    }
    const request = beginProjectNavigation();
    const reportError = captureDesktopErrorPublisher(captureErrorClear, setError, "foreground");
    try {
      const selectedPath = await bridge.chooseProjectFolder();
      if (!request.isCurrent() || !selectedPath) {
        return false;
      }
      const opened = await bridge.initOrOpenProject(selectedPath);
      if (!request.isCurrent()) return false;
      const writes = getPendingCanvasWrites(opened.workspaceRoot);
      if (writes.length) await Promise.allSettled(writes.map((write) => write.result));
      if (!request.isCurrent()) return false;
      const project = await readProjectForOpen(bridge, opened, request.isCurrent);
      if (!project) return false;
      setProjects((items) =>
        items.some((item) => item.projectId === project.projectId)
          ? items.map((item) => (item.projectId === project.projectId ? project : item))
          : [...items, project]
      );
      await loadProject(project);
      return true;
    } catch (caught) {
      if (request.isCurrent())
        reportError(`${t("openProjectFailedHint")}\n${errorMessage(caught)}`);
      return false;
    }
  }, [
    beginProjectNavigation,
    captureErrorClear,
    getPendingCanvasWrites,
    loadProject,
    setError,
    setProjects,
    t
  ]);

  const removeProject = useCallback(
    async (project: DesktopProjectSummary) => {
      if (!bridge) {
        return;
      }
      const request = captureProjectSelection("projects");
      await bridge.removeProject(project.projectId, projectInstanceIdentity(project));
      if (!request.isCurrent()) return;
      await readProjectCatalog(bridge, request.isCurrent, async (nextProjects) => {
        publishProjectCatalog(nextProjects);
        if (selectedProject?.projectId !== project.projectId) return;
        const nextProject = nextProjects[0];
        if (nextProject) {
          await loadProject(nextProject);
          return;
        }
        clearProjectSelection();
      });
    },
    [
      captureProjectSelection,
      clearProjectSelection,
      loadProject,
      readProjectCatalog,
      selectedProject?.projectId,
      publishProjectCatalog
    ]
  );

  return {
    clearInvalidRenameSelection,
    projectRefreshing: Boolean(refreshOwner?.isCurrent()),
    promptReadPending: Boolean(promptRead?.isCurrent()),
    promptIsWatched: Boolean(
      verifiedPromptWatch?.isCurrent() && verifiedPromptWatch === packageWatch.current
    ),
    handleOpenProject,
    loadProject,
    refreshGraph,
    refreshGraphAndLayout,
    refreshProjectDerivedState,
    refreshProjects,
    refreshProjectSummary,
    removeProject,
    updateProjectPrompt,
    updateProjectPromptPolicy
  };
}
