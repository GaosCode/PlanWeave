import { useCallback, useLayoutEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import {
  checkProjectReadAttempt,
  readProjectActiveCanvas,
  type CaptureRenameCatalog
} from "./projectActiveCanvas";
import { bridge } from "../bridge";
import type { createTranslator } from "../i18n";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import type { useDesktopProject } from "./useDesktopProject";
import type { DesktopSelectionReceipt } from "./useDesktopProjectSnapshot";
import {
  findManagedRenameProject,
  sameProjectInstance,
  projectInstanceIdentity,
  compareProjectInstances
} from "@planweave-ai/runtime/browser";
import { projectIdentityKey } from "./projectRenameIdentity";
import type {
  ProjectRenameHandler,
  RenameRequest,
  RenameResult,
  TaskCanvasRenameHandler
} from "../renameResult";

type PublishedProjectCatalog = { projects: DesktopProjectSummary[] };

type ProjectRenameRequest = {
  original: DesktopProjectSummary;
  sequence: number;
};
type ProjectRenameReceipt = ProjectRenameRequest & {
  name: string;
  managedTarget: DesktopProjectSummary | null;
};

type PendingManagedRenameRecovery = {
  original: DesktopProjectSummary;
  target: DesktopProjectSummary;
  isCurrent: () => boolean;
};

export type ManagedRenameSelectionRecovery = {
  project: DesktopProjectSummary | null;
  expectedTarget: DesktopProjectSummary;
  catalog: PublishedProjectCatalog;
  deferSelectionRecovery: () => void;
  isCurrent: () => boolean;
};

export function useDesktopProjectRenamePublication({
  setProjects,
  setSelectedProjectState,
  getSelectedProject,
  captureProjectSelection,
  publishProjectPinCatalog,
  waitForProjectPinSave
}: {
  setProjects: Dispatch<SetStateAction<DesktopProjectSummary[]>>;
  setSelectedProjectState: Dispatch<SetStateAction<DesktopProjectSummary | null>>;
  getSelectedProject: () => DesktopProjectSummary | null;
  captureProjectSelection: () => DesktopSelectionReceipt;
  publishProjectPinCatalog: (projects: DesktopProjectSummary[]) => void;
  waitForProjectPinSave: () => boolean | Promise<boolean>;
}) {
  const catalogSession = useRef<Map<string, ProjectRenameReceipt> | null>(null);
  const pendingManagedRenames = useRef(new Set<ProjectRenameRequest>());
  const pendingManagedRenameRecovery = useRef<PendingManagedRenameRecovery | null>(null);
  const catalogPublication = useRef(0);
  const catalogReadPublication = useRef<PublishedProjectCatalog>({ projects: [] });
  const actionSequence = useRef(0);
  const publishProjectCatalog = useCallback(
    (items: DesktopProjectSummary[]) => {
      const catalog = { projects: items };
      catalogReadPublication.current = catalog;
      setProjects(items);
      publishProjectPinCatalog(items);
    },
    [publishProjectPinCatalog, setProjects]
  );
  const captureRenameCatalog = useCallback<CaptureRenameCatalog>(() => {
    const session = catalogSession.current;
    const version = catalogPublication.current;
    const catalog = catalogReadPublication.current;
    const isCurrent = () =>
      session !== null &&
      catalogSession.current === session &&
      catalogPublication.current === version &&
      catalogReadPublication.current === catalog;
    return {
      isCurrent,
      publish: (projects) => {
        if (!isCurrent()) return false;
        publishProjectCatalog(projects);
        return true;
      }
    };
  }, [publishProjectCatalog]);
  useLayoutEffect(() => {
    const pending = pendingManagedRenames.current;
    catalogSession.current = new Map();
    return () => {
      catalogSession.current = null;
      pending.clear();
      pendingManagedRenameRecovery.current = null;
    };
  }, []);
  const getRenameRecovery = useCallback(
    (project: DesktopProjectSummary, catalog: DesktopProjectSummary[]) => {
      if (
        Array.from(pendingManagedRenames.current).some((request) =>
          sameProjectInstance(project, request.original)
        )
      )
        return { project: null };
      const recovery = pendingManagedRenameRecovery.current;
      if (!recovery?.isCurrent() || !sameProjectInstance(project, recovery.original)) return null;
      return {
        project: findManagedRenameProject(catalog, recovery.original, recovery.target),
        accept: () => {
          if (pendingManagedRenameRecovery.current !== recovery || !recovery.isCurrent())
            return false;
          pendingManagedRenameRecovery.current = null;
          return true;
        }
      };
    },
    []
  );
  const captureProjectRenamePublication = useCallback(
    (project: DesktopProjectSummary) => {
      const session = catalogSession.current;
      const sequence = ++actionSequence.current;
      const identity = projectIdentityKey(project);
      const catalogReadAtStart = catalogReadPublication.current;
      const matchesProject = (item: DesktopProjectSummary) => sameProjectInstance(item, project);
      const pending = pendingManagedRenames.current;
      const request = { original: project, sequence };
      if (project.kind === "managed" && session !== null) pending.add(request);
      const publish = async (updated: DesktopProjectSummary, confirmManagedMove: boolean) => {
        const api = bridge;
        if (!api || session === null || catalogSession.current !== session) return;
        const published = session.get(identity);
        if (published && published.sequence > sequence) return;
        const changedIdentity = updated.projectId !== project.projectId;
        const managedMove = changedIdentity && project.kind === "managed";
        if (managedMove && (updated.kind !== "managed" || updated.createdAt !== project.createdAt))
          return;
        const receipt: ProjectRenameReceipt = {
          ...request,
          name: updated.name,
          managedTarget: managedMove ? updated : null
        };
        session.set(identity, receipt);
        catalogPublication.current += 1;
        const isRenameCurrent = () =>
          catalogSession.current === session && session.get(identity) === receipt;
        const catalogAtReceipt = catalogReadPublication.current;
        const reconcile =
          catalogAtReceipt !== catalogReadAtStart ||
          (managedMove &&
            (confirmManagedMove || compareProjectInstances(updated, project) !== "moved")) ||
          (managedMove &&
            (Array.from(session.values()).some(
              (earlier) =>
                earlier.sequence < sequence &&
                earlier.managedTarget &&
                sameProjectInstance(project, earlier.managedTarget)
            ) ||
              Array.from(pending).some(
                (earlier) =>
                  earlier.sequence < sequence &&
                  earlier.original.projectId !== project.projectId &&
                  earlier.original.createdAt === project.createdAt &&
                  compareProjectInstances(project, earlier.original) === "moved"
              )));
        const matchesUpdated = (item: DesktopProjectSummary) => sameProjectInstance(item, updated);
        const deferSelectionRecovery = () => {
          const current = getSelectedProject();
          if (!isRenameCurrent() || !managedMove || !current || !matchesProject(current)) return;
          const selection = captureProjectSelection();
          pendingManagedRenameRecovery.current = {
            original: project,
            target: updated,
            isCurrent: () => isRenameCurrent() && selection.isCurrent()
          };
        };
        let confirmed = updated;
        let confirmedCatalog: DesktopProjectSummary[] | undefined;
        if (reconcile) {
          for (let attempt = 0; isRenameCurrent(); attempt++) {
            const catalogReadAtConfirmation = catalogReadPublication.current;
            const catalogVersionAtConfirmation = catalogPublication.current;
            const isConfirmationCurrent = () =>
              isRenameCurrent() && catalogReadPublication.current === catalogReadAtConfirmation;
            try {
              checkProjectReadAttempt(attempt);
              const catalog = await api.listProjects();
              if (isConfirmationCurrent()) {
                if (managedMove && catalogPublication.current !== catalogVersionAtConfirmation)
                  continue;
                const current = catalog.find(matchesUpdated);
                const managedTarget = managedMove
                  ? findManagedRenameProject(catalog, project, updated)
                  : null;
                if (!current || (managedMove && current !== managedTarget)) {
                  if (!managedMove) return;
                  const version = ++catalogPublication.current;
                  publishProjectCatalog(catalog);
                  const publishedCatalog = catalogReadPublication.current;
                  return {
                    targetMissing: true as const,
                    project: managedTarget,
                    expectedTarget: updated,
                    catalog: publishedCatalog,
                    deferSelectionRecovery,
                    isCurrent: () =>
                      isRenameCurrent() &&
                      catalogPublication.current === version &&
                      catalogReadPublication.current === publishedCatalog
                  };
                }
                confirmed = current;
                confirmedCatalog = catalog;
                break;
              }
            } catch (caught) {
              if (isConfirmationCurrent()) {
                deferSelectionRecovery();
                throw caught;
              }
            }
            if (!changedIdentity) return;
          }
          if (!isRenameCurrent()) return;
          receipt.name = confirmed.name;
        }
        const matchesOriginal = (item: DesktopProjectSummary) =>
          matchesProject(item) &&
          (reconcile || item.name === project.name || item.name === published?.name);
        setProjects((items) => {
          if (changedIdentity && items.some(matchesUpdated)) {
            return items
              .filter((item) => !matchesOriginal(item))
              .map((item) => (matchesUpdated(item) ? confirmed : item));
          }
          return items.map((item) => {
            if (!matchesOriginal(item)) return item;
            return project.kind === "managed" ? confirmed : { ...item, name: confirmed.name };
          });
        });
        if (!changedIdentity) {
          setSelectedProjectState((current) =>
            current && matchesOriginal(current) && current.name !== confirmed.name
              ? { ...current, name: confirmed.name }
              : current
          );
        } else if (confirmedCatalog) {
          publishProjectPinCatalog(confirmedCatalog);
        }
        return {
          targetMissing: false as const,
          project: confirmed,
          expectedTarget: updated,
          catalog: catalogReadPublication.current,
          deferSelectionRecovery,
          needsCatalogConfirmation: () =>
            managedMove && !reconcile && catalogReadPublication.current === catalogAtReceipt,
          isCurrent: isRenameCurrent
        };
      };
      return {
        prepare: () => {
          if (catalogSession.current !== session) return false;
          if (project.kind !== "managed") return true;
          const ready = waitForProjectPinSave();
          return typeof ready === "boolean"
            ? ready
            : ready.then((saved) => saved && catalogSession.current === session);
        },
        publish,
        finish: () => pending.delete(request)
      };
    },
    [
      captureProjectSelection,
      getSelectedProject,
      publishProjectCatalog,
      publishProjectPinCatalog,
      setProjects,
      setSelectedProjectState,
      waitForProjectPinSave
    ]
  );
  const resetRenamePublication = useCallback(() => {
    catalogSession.current = new Map();
    pendingManagedRenames.current.clear();
    pendingManagedRenameRecovery.current = null;
    catalogReadPublication.current = { projects: [] };
  }, []);
  return {
    catalogPublication,
    catalogReadPublication,
    publishProjectCatalog,
    captureRenameCatalog,
    getRenameRecovery,
    captureProjectRenamePublication,
    resetRenamePublication
  };
}

export async function recoverManagedProjectSelection({
  original,
  recovery,
  captureRenameCatalog,
  catalogReadPublication,
  getSelectedProject,
  getPendingProjectOpen,
  captureProjectNavigation,
  captureProjectSelection,
  clearSelection,
  load,
  reportError
}: {
  original: DesktopProjectSummary;
  recovery: ManagedRenameSelectionRecovery;
  captureRenameCatalog: CaptureRenameCatalog;
  catalogReadPublication: { current: PublishedProjectCatalog };
  getSelectedProject: () => DesktopProjectSummary | null;
  getPendingProjectOpen: () => Promise<void> | undefined;
  captureProjectNavigation: () => DesktopSelectionReceipt;
  captureProjectSelection: () => DesktopSelectionReceipt;
  clearSelection: () => void;
  load: (project: DesktopProjectSummary, canvasId: string | null) => Promise<void>;
  reportError: (message: string) => void;
}) {
  const api = bridge;
  if (!api || original.kind !== "managed") return;
  const selection = captureProjectSelection();
  const stillShowsOriginal = () => {
    const current = getSelectedProject();
    return (
      selection.isCurrent() &&
      recovery.isCurrent() &&
      current !== null &&
      sameProjectInstance(current, original)
    );
  };
  let catalog = recovery.catalog;
  let target = recovery.project;
  for (let attempt = 0; stillShowsOriginal(); attempt++) {
    try {
      checkProjectReadAttempt(attempt);
    } catch (caught) {
      recovery.deferSelectionRecovery();
      reportError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    const pending = getPendingProjectOpen();
    if (pending) {
      await pending;
      continue;
    }
    if (catalog !== catalogReadPublication.current) {
      catalog = catalogReadPublication.current;
      target = findManagedRenameProject(catalog.projects, original, recovery.expectedTarget);
    }
    if (!target) {
      clearSelection();
      return;
    }
    const navigation = captureProjectNavigation();
    const readIsCurrent = () =>
      navigation.isCurrent() && catalog === catalogReadPublication.current;
    let read: Awaited<ReturnType<typeof readProjectActiveCanvas>>;
    try {
      read = await readProjectActiveCanvas(
        api,
        target,
        captureRenameCatalog,
        () => readIsCurrent() && stillShowsOriginal()
      );
    } catch (caught) {
      if (!readIsCurrent()) continue;
      if (!stillShowsOriginal()) return;
      recovery.deferSelectionRecovery();
      reportError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    const current = readIsCurrent() && stillShowsOriginal();
    if (read.publish?.() === false || !current) continue;
    if (!read.project) return clearSelection();
    await load(read.project, read.project.activeCanvasId);
    return;
  }
}

type RenameActionsOptions = {
  captureErrorClear: CaptureDesktopErrorClear;
  projectState: Pick<
    ReturnType<typeof useDesktopProject>,
    | "captureProjectNavigation"
    | "captureProjectRenamePublication"
    | "captureProjectSelection"
    | "recoverRenamedProjectSelection"
    | "refreshProjects"
  >;
  renameTaskCanvas: TaskCanvasRenameHandler;
  setError: (message: string | null) => void;
  t: ReturnType<typeof createTranslator>;
};

export function useDesktopRenameActions({
  captureErrorClear,
  projectState,
  renameTaskCanvas,
  setError,
  t
}: RenameActionsOptions) {
  const {
    captureProjectNavigation,
    captureProjectRenamePublication,
    captureProjectSelection,
    recoverRenamedProjectSelection,
    refreshProjects
  } = projectState;
  const save = useCallback(
    async (
      name: string,
      request: RenameRequest,
      persist: (
        api: NonNullable<typeof bridge>,
        updateError: (message: string | null) => void
      ) => Promise<unknown>
    ): Promise<RenameResult> => {
      if (!request.isCurrent() || !name.trim()) return { status: "cancelled" };
      const publishIfCurrent = captureErrorClear();
      const updateError = (message: string | null) => {
        if (message === null) publishIfCurrent();
        else publishIfCurrent(() => setError(message));
      };
      try {
        if (!bridge) throw new Error(t("bridgeUnavailable"));
        await persist(bridge, updateError);
        if (!request.isCurrent()) return { status: "cancelled" };
        updateError(null);
        return { status: "saved" };
      } catch (caught) {
        if (!request.isCurrent()) return { status: "cancelled" };
        const error = caught instanceof Error ? caught.message : String(caught);
        updateError(error);
        return { status: "failed", error };
      }
    },
    [captureErrorClear, setError, t]
  );

  const handleRenameProject: ProjectRenameHandler = useCallback(
    async (project, name, request) => {
      const selection = captureProjectSelection();
      const navigation = captureProjectNavigation();
      let isSaveOwnerCurrent = () => selection.isCurrent() && navigation.isCurrent();
      const saveRequest = { isCurrent: () => request.isCurrent() && isSaveOwnerCurrent() };
      return save(name, saveRequest, async (api, updateError) => {
        const rename = captureProjectRenamePublication(project);
        try {
          const ready = rename.prepare();
          if (!(typeof ready === "boolean" ? ready : await ready)) return;
          const { projectId, ...identity } = projectInstanceIdentity(project);
          const updated = await api.renameProject(projectId, name.trim(), identity);
          let confirmManagedMove = !saveRequest.isCurrent();
          for (let attempt = 0; ; attempt++) {
            checkProjectReadAttempt(attempt);
            const publication = await rename.publish(updated, confirmManagedMove);
            if (!publication) return;
            if (publication.targetMissing) {
              await recoverRenamedProjectSelection(
                project,
                {
                  ...publication,
                  isCurrent: () => selection.isCurrent() && publication.isCurrent()
                },
                updateError
              );
              if (publication.isCurrent() || !selection.isCurrent()) return;
              continue;
            }
            if (!publication.isCurrent()) return;
            let refreshAccepted = false;
            const relocated =
              project.kind === "managed" && publication.project.rootPath !== project.rootPath;
            if (saveRequest.isCurrent()) {
              isSaveOwnerCurrent = () => refreshAccepted;
              refreshAccepted = await refreshProjects({
                afterProjectRename: true,
                managedRenameRecovery: relocated
                  ? {
                      original: project,
                      target: publication.project,
                      defer: publication.deferSelectionRecovery
                    }
                  : undefined,
                selectProjectId: publication.project.projectId,
                isCurrent: publication.isCurrent,
                throwOnErrors: true,
                updateError
              });
            }
            if (refreshAccepted || !relocated) return;
            if (publication.needsCatalogConfirmation()) {
              confirmManagedMove = true;
              continue;
            }
            await recoverRenamedProjectSelection(project, publication, updateError);
            return;
          }
        } finally {
          rename.finish();
        }
      });
    },
    [
      captureProjectNavigation,
      captureProjectRenamePublication,
      captureProjectSelection,
      recoverRenamedProjectSelection,
      refreshProjects,
      save
    ]
  );

  const handleRenameTaskCanvas: TaskCanvasRenameHandler = useCallback(
    async (project, canvasId, name, request) => {
      if (!request.isCurrent() || !name.trim()) return { status: "cancelled" };
      if (!bridge) {
        const error = t("bridgeUnavailable");
        setError(error);
        return { status: "failed", error };
      }
      return renameTaskCanvas(project, canvasId, name.trim(), request);
    },
    [renameTaskCanvas, setError, t]
  );
  return { handleRenameProject, handleRenameTaskCanvas };
}

export type { RenameActionsOptions };
