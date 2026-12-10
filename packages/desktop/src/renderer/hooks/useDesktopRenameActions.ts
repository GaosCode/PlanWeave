import { useCallback, useLayoutEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge } from "../bridge";
import { isDesktopHomeTransitionPending } from "../desktopHomeTransition";
import type { createTranslator } from "../i18n";
import type { DesktopSettingsUpdate } from "../types";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import type { useDesktopProject } from "./useDesktopProject";
import type { DesktopSelectionReceipt } from "./useDesktopProjectSnapshot";
import type {
  ProjectRenameHandler,
  RenameRequest,
  RenameResult,
  TaskCanvasRenameHandler
} from "../renameResult";

function matchesProjectIdentity(left: DesktopProjectSummary, right: DesktopProjectSummary) {
  return (
    left.projectId === right.projectId &&
    left.rootPath === right.rootPath &&
    left.workspaceRoot === right.workspaceRoot
  );
}

type PublishedProjectCatalog = { projects: DesktopProjectSummary[] };

type ProjectRenameReceipt = {
  original: DesktopProjectSummary;
  sequence: number;
  name: string;
  pendingPinTarget: DesktopProjectSummary | null;
};

function takeConfirmedPinTarget(
  session: Map<string, ProjectRenameReceipt>,
  receipt: ProjectRenameReceipt,
  catalog?: DesktopProjectSummary[]
) {
  const target = receipt.pendingPinTarget;
  if (!target || isDesktopHomeTransitionPending()) return;
  receipt.pendingPinTarget = null;
  const successor = session.get(target.projectId);
  if (
    successor &&
    successor.sequence > receipt.sequence &&
    matchesProjectIdentity(successor.original, target)
  )
    return;
  if (
    catalog &&
    (catalog.some((item) => item.projectId === receipt.original.projectId) ||
      !catalog.some((item) => matchesProjectIdentity(item, target)))
  )
    return;
  return target.projectId;
}

function migratePinnedProjects(
  updateSettings: (update: DesktopSettingsUpdate) => void,
  migrations: Map<string, string>
) {
  if (migrations.size === 0) return;
  updateSettings(({ pinnedProjectIds }) =>
    pinnedProjectIds.some((id) => migrations.has(id))
      ? { pinnedProjectIds: [...new Set(pinnedProjectIds.map((id) => migrations.get(id) ?? id))] }
      : {}
  );
}

type PendingManagedRenameRecovery = {
  original: DesktopProjectSummary;
  target: DesktopProjectSummary;
  isCurrent: () => boolean;
};

export type ManagedRenameSelectionRecovery = {
  project: DesktopProjectSummary | null;
  catalog: PublishedProjectCatalog;
  deferSelectionRecovery: () => void;
  isCurrent: () => boolean;
};

export function useDesktopProjectRenamePublication({
  setProjects,
  setSelectedProjectState,
  getSelectedProject,
  captureProjectSelection,
  updateSettings
}: {
  setProjects: Dispatch<SetStateAction<DesktopProjectSummary[]>>;
  setSelectedProjectState: Dispatch<SetStateAction<DesktopProjectSummary | null>>;
  getSelectedProject: () => DesktopProjectSummary | null;
  captureProjectSelection: () => DesktopSelectionReceipt;
  updateSettings: (update: DesktopSettingsUpdate) => void;
}) {
  const catalogSession = useRef<Map<string, ProjectRenameReceipt> | null>(null);
  const pendingManagedRenames = useRef(new Set<(project: DesktopProjectSummary) => boolean>());
  const pendingManagedRenameRecovery = useRef<PendingManagedRenameRecovery | null>(null);
  const catalogPublication = useRef(0);
  const catalogReadPublication = useRef<PublishedProjectCatalog>({ projects: [] });
  const publishProjectCatalog = useCallback(
    (items: DesktopProjectSummary[]) => {
      catalogReadPublication.current = { projects: items };
      setProjects(items);
      const session = catalogSession.current;
      if (!session) return;
      const migrations = new Map<string, string>();
      for (const [originalId, receipt] of session) {
        const targetId = takeConfirmedPinTarget(session, receipt, items);
        if (targetId) migrations.set(originalId, targetId);
      }
      migratePinnedProjects(updateSettings, migrations);
    },
    [setProjects, updateSettings]
  );
  const renameSequence = useRef(0);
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
      if (Array.from(pendingManagedRenames.current).some((matches) => matches(project)))
        return { project: null };
      const recovery = pendingManagedRenameRecovery.current;
      if (!recovery?.isCurrent() || !matchesProjectIdentity(project, recovery.original))
        return null;
      return {
        project:
          catalog.find((item) => matchesProjectIdentity(item, recovery.target)) ??
          catalog.find((item) => matchesProjectIdentity(item, recovery.original)) ??
          null,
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
      const sequence = ++renameSequence.current;
      const catalogReadAtStart = catalogReadPublication.current;
      const matchesProject = (item: DesktopProjectSummary) => matchesProjectIdentity(item, project);
      const pending = pendingManagedRenames.current;
      if (project.kind === "managed" && session !== null) pending.add(matchesProject);
      const publish = async (updated: DesktopProjectSummary) => {
        const api = bridge;
        if (!api || session === null || catalogSession.current !== session) return;
        const published = session.get(project.projectId);
        if (published && published.sequence > sequence) return;
        const changedIdentity = updated.projectId !== project.projectId;
        const managedMove = changedIdentity && project.kind === "managed";
        const receipt = {
          original: project,
          sequence,
          name: updated.name,
          pendingPinTarget:
            published?.sequence === sequence
              ? published.pendingPinTarget
              : managedMove
                ? updated
                : null
        };
        session.set(project.projectId, receipt);
        catalogPublication.current += 1;
        const isRenameCurrent = () =>
          catalogSession.current === session && session.get(project.projectId) === receipt;
        const reconcile = catalogReadPublication.current !== catalogReadAtStart;
        const matchesUpdated = (item: DesktopProjectSummary) =>
          matchesProjectIdentity(item, updated);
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
          while (isRenameCurrent()) {
            const catalogReadAtConfirmation = catalogReadPublication.current;
            const catalogVersionAtConfirmation = catalogPublication.current;
            const isConfirmationCurrent = () =>
              isRenameCurrent() && catalogReadPublication.current === catalogReadAtConfirmation;
            try {
              const catalog = await api.listProjects();
              if (isConfirmationCurrent()) {
                if (managedMove && catalogPublication.current !== catalogVersionAtConfirmation)
                  continue;
                const current = catalog.find(matchesUpdated);
                if (!current) {
                  if (!managedMove) return;
                  const version = ++catalogPublication.current;
                  publishProjectCatalog(catalog);
                  const publishedCatalog = catalogReadPublication.current;
                  return {
                    targetMissing: true as const,
                    project: catalog.find(matchesProject) ?? null,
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
        } else {
          const targetId = takeConfirmedPinTarget(session, receipt, confirmedCatalog);
          if (targetId)
            migratePinnedProjects(updateSettings, new Map([[project.projectId, targetId]]));
        }
        return {
          targetMissing: false as const,
          project: confirmed,
          catalog: catalogReadPublication.current,
          deferSelectionRecovery,
          isCurrent: isRenameCurrent
        };
      };
      return { publish, finish: () => pending.delete(matchesProject) };
    },
    [
      captureProjectSelection,
      getSelectedProject,
      publishProjectCatalog,
      setProjects,
      setSelectedProjectState,
      updateSettings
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
    getRenameRecovery,
    captureProjectRenamePublication,
    resetRenamePublication
  };
}

export async function recoverManagedProjectSelection({
  original,
  recovery,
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
      matchesProjectIdentity(current, original)
    );
  };
  const { project: updated } = recovery;
  let catalog = recovery.catalog;
  let target = updated;
  while (stillShowsOriginal()) {
    const pending = getPendingProjectOpen();
    if (pending) {
      await pending;
      continue;
    }
    if (catalog !== catalogReadPublication.current) {
      catalog = catalogReadPublication.current;
      target =
        catalog.projects.find((item) => updated && matchesProjectIdentity(item, updated)) ??
        catalog.projects.find((item) => matchesProjectIdentity(item, original)) ??
        null;
    }
    if (!target) {
      clearSelection();
      return;
    }
    const navigation = captureProjectNavigation();
    const readIsCurrent = () =>
      navigation.isCurrent() && catalog === catalogReadPublication.current;
    let canvasId: string | null;
    try {
      canvasId = await api.getActiveTaskCanvasId(target.rootPath);
    } catch (caught) {
      if (!readIsCurrent()) continue;
      if (!stillShowsOriginal()) return;
      recovery.deferSelectionRecovery();
      reportError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    if (!readIsCurrent()) continue;
    if (!stillShowsOriginal()) return;
    await load({ ...target, activeCanvasId: canvasId }, canvasId);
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
          const updated = await api.renameProject(project.projectId, name.trim());
          let publication = await rename.publish(updated);
          while (publication?.targetMissing) {
            const missing = publication;
            await recoverRenamedProjectSelection(
              project,
              {
                ...missing,
                isCurrent: () => selection.isCurrent() && missing.isCurrent()
              },
              updateError
            );
            if (missing.isCurrent() || !selection.isCurrent()) return;
            publication = await rename.publish(updated);
          }
          if (!publication?.isCurrent()) return;
          let refreshAccepted = false;
          const relocated =
            project.kind === "managed" && publication.project.rootPath !== project.rootPath;
          if (saveRequest.isCurrent()) {
            isSaveOwnerCurrent = () => refreshAccepted;
            refreshAccepted = await refreshProjects({
              afterProjectRename: true,
              managedRenameRecovery: relocated
                ? { target: publication.project, defer: publication.deferSelectionRecovery }
                : undefined,
              selectProjectId: publication.project.projectId,
              isCurrent: publication.isCurrent,
              throwOnErrors: true,
              updateError
            });
          }
          if (!refreshAccepted && relocated)
            await recoverRenamedProjectSelection(project, publication, updateError);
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
