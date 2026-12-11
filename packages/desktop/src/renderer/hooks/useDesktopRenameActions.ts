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
    left.kind === right.kind &&
    left.rootPath === right.rootPath &&
    left.workspaceRoot === right.workspaceRoot &&
    left.createdAt === right.createdAt
  );
}

function projectIdentityKey(project: DesktopProjectSummary): string {
  const { projectId, kind, rootPath, workspaceRoot, createdAt } = project;
  return JSON.stringify([projectId, kind, rootPath, workspaceRoot, createdAt]);
}

type PublishedProjectCatalog = { projects: DesktopProjectSummary[] };

type ProjectRenameRequest = {
  original: DesktopProjectSummary;
  sequence: number;
  priorPinSourceSequence?: number;
};
type ProjectRenameReceipt = ProjectRenameRequest & {
  name: string;
  pinTarget: DesktopProjectSummary | null;
  pinMigrationPending: boolean;
};
type ProjectPinAction = { project: DesktopProjectSummary; sequence: number; pinned: boolean };
type ProjectPinActions = { latest: ProjectPinAction; byIdentity: Map<string, ProjectPinAction> };

function takeConfirmedPinTarget(
  session: Map<string, ProjectRenameReceipt>,
  pending: Set<ProjectRenameRequest>,
  receipt: ProjectRenameReceipt,
  catalog: DesktopProjectSummary[],
  pinActions: Map<string, ProjectPinActions>
) {
  let target = receipt.pinTarget;
  if (!receipt.pinMigrationPending || !target || isDesktopHomeTransitionPending()) return;
  let sequence = receipt.sequence;
  let latestPinAction: ProjectPinAction | undefined;
  while (true) {
    const identity = projectIdentityKey(target);
    const action = pinActions.get(target.projectId)?.byIdentity.get(identity);
    if (
      action &&
      action.sequence > sequence &&
      (!latestPinAction || action.sequence > latestPinAction.sequence)
    )
      latestPinAction = action;
    const successor = session.get(identity);
    if (!successor?.pinTarget || successor.sequence <= sequence) break;
    target = successor.pinTarget;
    sequence = successor.sequence;
  }
  const lastTargetReceipt = session.get(projectIdentityKey(target));
  for (const request of pending) {
    if (
      request.sequence > sequence &&
      (!lastTargetReceipt || request.sequence > lastTargetReceipt.sequence) &&
      matchesProjectIdentity(request.original, target)
    )
      return;
  }
  receipt.pinMigrationPending = false;
  if (
    catalog.some((item) => matchesProjectIdentity(item, receipt.original)) ||
    !catalog.some((item) => matchesProjectIdentity(item, target))
  )
    return;
  return { projectId: target.projectId, pinned: latestPinAction?.pinned !== false };
}

function ownsPin(receipt: ProjectRenameReceipt, action: ProjectPinAction | undefined): boolean {
  if (!action) return receipt.priorPinSourceSequence === undefined;
  const matchesAction = matchesProjectIdentity(action.project, receipt.original);
  const prior = receipt.priorPinSourceSequence;
  if (prior !== undefined) return matchesAction && action.sequence > prior;
  return action.sequence <= receipt.sequence || matchesAction;
}

function reconcilePinnedProjects(
  session: Map<string, ProjectRenameReceipt>,
  pending: Set<ProjectRenameRequest>,
  catalog: DesktopProjectSummary[],
  pinActions: Map<string, ProjectPinActions>,
  isCurrent: () => boolean,
  updateSettings: (update: DesktopSettingsUpdate) => void
) {
  const migrations = new Map<
    string,
    Array<{ receipt: ProjectRenameReceipt; target: { projectId: string; pinned: boolean } }>
  >();
  for (const receipt of session.values()) {
    const target = takeConfirmedPinTarget(session, pending, receipt, catalog, pinActions);
    if (!target) continue;
    const { projectId } = receipt.original;
    const candidates = migrations.get(projectId) ?? [];
    candidates.push({ receipt, target });
    migrations.set(projectId, candidates);
  }
  if (migrations.size === 0) return;
  updateSettings(({ pinnedProjectIds }) => {
    if (!isCurrent() || isDesktopHomeTransitionPending()) return {};
    const nextPinnedProjectIds = pinnedProjectIds.flatMap((id) => {
      const action = pinActions.get(id)?.latest;
      const migration = migrations.get(id)?.find(({ receipt }) => ownsPin(receipt, action));
      if (!migration) return [id];
      return migration.target.pinned ? [migration.target.projectId] : [];
    });
    return nextPinnedProjectIds.length !== pinnedProjectIds.length ||
      nextPinnedProjectIds.some((id, index) => id !== pinnedProjectIds[index])
      ? { pinnedProjectIds: [...new Set(nextPinnedProjectIds)] }
      : {};
  });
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
  const pendingManagedRenames = useRef(new Set<ProjectRenameRequest>());
  const pendingManagedRenameRecovery = useRef<PendingManagedRenameRecovery | null>(null);
  const catalogPublication = useRef(0);
  const catalogReadPublication = useRef<PublishedProjectCatalog>({ projects: [] });
  const explicitPinActions = useRef(new Map<string, ProjectPinActions>());
  const actionSequence = useRef(0);
  const setProjectPinned = useCallback(
    (project: DesktopProjectSummary, pinned: boolean) => {
      const session = catalogSession.current;
      if (!session || isDesktopHomeTransitionPending()) return;
      const { projectId } = project;
      const action = { project, sequence: ++actionSequence.current, pinned };
      const byIdentity =
        explicitPinActions.current.get(projectId)?.byIdentity ??
        new Map<string, ProjectPinAction>();
      byIdentity.set(projectIdentityKey(project), action);
      explicitPinActions.current.set(projectId, { latest: action, byIdentity });
      updateSettings(({ pinnedProjectIds }) => {
        if (catalogSession.current !== session || isDesktopHomeTransitionPending()) return {};
        if (pinnedProjectIds.includes(projectId) === pinned) return {};
        return {
          pinnedProjectIds: pinned
            ? [...pinnedProjectIds, projectId]
            : pinnedProjectIds.filter((id) => id !== projectId)
        };
      });
    },
    [updateSettings]
  );
  const reconcileConfirmedPins = useCallback(
    (catalog: PublishedProjectCatalog, projects = catalog.projects) => {
      const session = catalogSession.current;
      if (!session) return;
      reconcilePinnedProjects(
        session,
        pendingManagedRenames.current,
        projects,
        explicitPinActions.current,
        () => catalogSession.current === session && catalogReadPublication.current === catalog,
        updateSettings
      );
    },
    [updateSettings]
  );
  const publishProjectCatalog = useCallback(
    (items: DesktopProjectSummary[]) => {
      const catalog = { projects: items };
      catalogReadPublication.current = catalog;
      setProjects(items);
      reconcileConfirmedPins(catalog);
    },
    [reconcileConfirmedPins, setProjects]
  );
  useLayoutEffect(() => {
    const pending = pendingManagedRenames.current;
    const pinActions = explicitPinActions.current;
    catalogSession.current = new Map();
    return () => {
      catalogSession.current = null;
      pending.clear();
      pinActions.clear();
      pendingManagedRenameRecovery.current = null;
    };
  }, []);
  const getRenameRecovery = useCallback(
    (project: DesktopProjectSummary, catalog: DesktopProjectSummary[]) => {
      if (
        Array.from(pendingManagedRenames.current).some((request) =>
          matchesProjectIdentity(project, request.original)
        )
      )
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
      const sequence = ++actionSequence.current;
      const identity = projectIdentityKey(project);
      const catalogReadAtStart = catalogReadPublication.current;
      const matchesProject = (item: DesktopProjectSummary) => matchesProjectIdentity(item, project);
      const pending = pendingManagedRenames.current;
      let priorPinSourceSequence: number | undefined;
      if (project.kind === "managed" && session) {
        const unconfirmed = Array.from(session.values()).filter((item) => item.pinMigrationPending);
        for (const earlier of [...pending, ...unconfirmed]) {
          if (earlier.original.projectId !== project.projectId || matchesProject(earlier.original))
            continue;
          priorPinSourceSequence = Math.min(
            priorPinSourceSequence ?? earlier.sequence,
            earlier.sequence
          );
        }
      }
      const request = { original: project, sequence, priorPinSourceSequence };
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
          pinTarget: managedMove ? updated : null,
          pinMigrationPending:
            published?.sequence === sequence ? published.pinMigrationPending : managedMove
        };
        session.set(identity, receipt);
        catalogPublication.current += 1;
        const isRenameCurrent = () =>
          catalogSession.current === session && session.get(identity) === receipt;
        const catalogAtReceipt = catalogReadPublication.current;
        const reconcile =
          catalogAtReceipt !== catalogReadAtStart ||
          (managedMove && confirmManagedMove) ||
          (managedMove &&
            (Array.from(session.values()).some(
              (earlier) =>
                earlier.sequence < sequence &&
                earlier.pinTarget &&
                matchesProjectIdentity(earlier.pinTarget, project)
            ) ||
              Array.from(pending).some(
                (earlier) =>
                  earlier.sequence < sequence &&
                  earlier.original.projectId !== project.projectId &&
                  earlier.original.createdAt === project.createdAt
              )));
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
        } else if (confirmedCatalog) {
          reconcileConfirmedPins(catalogReadPublication.current, confirmedCatalog);
        }
        return {
          targetMissing: false as const,
          project: confirmed,
          catalog: catalogReadPublication.current,
          deferSelectionRecovery,
          needsCatalogConfirmation: () =>
            managedMove && !reconcile && catalogReadPublication.current === catalogAtReceipt,
          isCurrent: isRenameCurrent
        };
      };
      return { publish, finish: () => pending.delete(request) };
    },
    [
      captureProjectSelection,
      getSelectedProject,
      publishProjectCatalog,
      reconcileConfirmedPins,
      setProjects,
      setSelectedProjectState
    ]
  );
  const resetRenamePublication = useCallback(() => {
    catalogSession.current = new Map();
    pendingManagedRenames.current.clear();
    explicitPinActions.current.clear();
    pendingManagedRenameRecovery.current = null;
    catalogReadPublication.current = { projects: [] };
  }, []);
  return {
    catalogPublication,
    catalogReadPublication,
    publishProjectCatalog,
    getRenameRecovery,
    captureProjectRenamePublication,
    resetRenamePublication,
    setProjectPinned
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
          const { projectId, createdAt, kind, rootPath, workspaceRoot } = project;
          const updated = await api.renameProject(projectId, name.trim(), {
            createdAt,
            kind,
            rootPath,
            workspaceRoot
          });
          let confirmManagedMove = !saveRequest.isCurrent();
          while (true) {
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
                  ? { target: publication.project, defer: publication.deferSelectionRecovery }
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
