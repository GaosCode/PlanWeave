import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SetStateAction
} from "react";
import type { CanvasRuntimeAvailability } from "@planweave-ai/collaboration-protocol/canvas/runtime-availability";
import type {
  WorkspaceCanvasCommandLabels,
  WorkspaceCanvasCommandSnapshot
} from "../collaboration/workspaceCanvasCommandView";
import type { CollaborationCanvasBindingReplicaProjection } from "../../shared/canvasReplicaIpc";
import type { WorkspaceCanvasLocator } from "../../shared/canvasLocator";
import type {
  WorkspaceCanvasProjection,
  WorkspaceCanvasProjectionStatus
} from "../../shared/workspaceCanvasProjection";
import type {
  WorkspaceCanvasCommandBridge,
  WorkspaceCanvasSubmitInput,
  WorkspaceCanvasSubmitResult
} from "./useWorkspaceCanvasCommands";

export function workspaceLocatorEquals(
  left: WorkspaceCanvasLocator,
  right: WorkspaceCanvasLocator
): boolean {
  return (
    left.connectionProfileId === right.connectionProfileId &&
    left.workspaceId === right.workspaceId &&
    left.projectId === right.projectId &&
    left.canvasId === right.canvasId
  );
}

export function snapshotFromWorkspaceProjection(
  projection: WorkspaceCanvasProjection,
  labels: WorkspaceCanvasCommandLabels,
  connectionPhase: WorkspaceCanvasCommandSnapshot["connectionPhase"]
): WorkspaceCanvasCommandSnapshot {
  const conflict = projection.status === "conflicted" ? projection.conflict : null;
  const effectiveConnectionPhase =
    projection.authorityMode === "offline_cache_readonly" ? "disconnected" : connectionPhase;
  const lastError =
    projection.status === "conflicted" && conflict
      ? labels.staleRevision(conflict.expectedRevision, conflict.authoritativeRevision)
      : projection.status === "rejected" && projection.rejectCode
        ? labels.rejected(projection.rejectCode)
        : null;
  return {
    session: {
      canvasId: projection.locator.canvasId,
      revision: projection.replica.revision,
      contentDigest: projection.replica.contentDigest,
      lastOperationId: null,
      lastJournalEntryId: null,
      pendingOperationId: projection.replica.optimisticOperationIds[0] ?? null,
      lastConflict: conflict,
      lastRejectCode: projection.status === "rejected" ? projection.rejectCode : null
    },
    connectionPhase: effectiveConnectionPhase,
    lastError,
    lastStaleConflict: conflict,
    busy: projection.status === "pending"
  };
}

export type WorkspaceCanvasSessionView = {
  sessionAuthority: object;
  snapshot: WorkspaceCanvasCommandSnapshot;
  projection: CollaborationCanvasBindingReplicaProjection | null;
  projectionStatus: WorkspaceCanvasProjectionStatus | null;
  initialRuntimeAvailability: CanvasRuntimeAvailability | null;
  submit: (input: WorkspaceCanvasSubmitInput) => Promise<WorkspaceCanvasSubmitResult>;
  reconnect: () => Promise<boolean>;
  readProjection: () => CollaborationCanvasBindingReplicaProjection | null;
};

const IDLE_SNAPSHOT: WorkspaceCanvasCommandSnapshot = {
  session: null,
  connectionPhase: "idle",
  lastError: null,
  lastStaleConflict: null,
  busy: false
};

const RETIRED_SUBMIT_RESULT: WorkspaceCanvasSubmitResult = {
  status: "retired",
  ok: false,
  error: null,
  staleConflict: null
};

/**
 * Renderer adapter for the main-process Workspace Canvas Session.
 * Durable reconnect/idempotency stay in main; this hook only opens, displays, and submits.
 */
export function useWorkspaceCanvasSession(input: {
  authorityKey: string;
  api: WorkspaceCanvasCommandBridge | null;
  labels: WorkspaceCanvasCommandLabels;
  locator: WorkspaceCanvasLocator | null;
  sessionConnected: boolean;
}): WorkspaceCanvasSessionView {
  const generation = useRef(0);
  const submitOwner = useRef<{ isCurrent?: () => boolean } | null>(null);
  const locatorKey = JSON.stringify(input.locator);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Home, bridge and connection changes retire the current session authority.
  const authority = useMemo(
    () => ({ locatorKey }),
    [input.api, input.authorityKey, locatorKey, input.sessionConnected]
  );
  const activeAuthority = useRef<typeof authority | null>(null);
  useLayoutEffect(() => {
    activeAuthority.current = authority;
    submitOwner.current = null;
    generation.current += 1;
    return () => {
      activeAuthority.current = null;
      generation.current += 1;
    };
  }, [authority]);
  const [workspaceView, setWorkspaceView] = useState<{
    authority: typeof authority;
    projection: WorkspaceCanvasProjection;
  } | null>(null);
  const publishedProjection = useRef<typeof workspaceView>(null);
  const [snapshotState, setSnapshotState] = useState({ authority, value: IDLE_SNAPSHOT });
  const snapshot = snapshotState.authority === authority ? snapshotState.value : IDLE_SNAPSHOT;
  const setSnapshot = useCallback(
    (update: SetStateAction<WorkspaceCanvasCommandSnapshot>) => {
      setSnapshotState((current) => ({
        authority,
        value:
          typeof update === "function"
            ? update(current.authority === authority ? current.value : IDLE_SNAPSHOT)
            : update
      }));
    },
    [authority]
  );
  const publishProjection = useCallback(
    (projection: WorkspaceCanvasProjection): string | null => {
      const previous = publishedProjection.current;
      if (
        previous?.authority === authority &&
        previous.projection.replica.authorityId === projection.replica.authorityId
      ) {
        if (previous.projection.replica.revision > projection.replica.revision) return null;
        if (
          previous.projection.replica.revision === projection.replica.revision &&
          previous.projection.replica.contentDigest !== projection.replica.contentDigest
        ) {
          const message = "The Workspace projection has conflicting content at the same revision.";
          setSnapshot((current) => ({ ...current, busy: false, lastError: message }));
          return message;
        }
      }
      publishedProjection.current = { authority, projection };
      setWorkspaceView({ authority, projection });
      const nextSnapshot = snapshotFromWorkspaceProjection(projection, input.labels, "connected");
      setSnapshot(
        submitOwner.current?.isCurrent?.() === false
          ? { ...nextSnapshot, lastError: null, lastStaleConflict: null }
          : nextSnapshot
      );
      return null;
    },
    [authority, input.labels, setSnapshot]
  );
  const activeWorkspaceProjection =
    workspaceView &&
    workspaceView.authority === authority &&
    input.locator &&
    workspaceLocatorEquals(workspaceView.projection.locator, input.locator)
      ? workspaceView.projection
      : null;

  useEffect(() => {
    if (!input.api || !input.locator) {
      setWorkspaceView(null);
      if (input.locator) {
        setSnapshot({
          ...IDLE_SNAPSHOT,
          connectionPhase: input.sessionConnected ? "idle" : "disconnected"
        });
      }
      return undefined;
    }
    const activeApi = input.api;
    const locator = input.locator;
    const openedGeneration = generation.current;
    let active = true;
    let opened = false;
    const applyProjection = (projection: WorkspaceCanvasProjection) => {
      if (
        !active ||
        generation.current !== openedGeneration ||
        !workspaceLocatorEquals(projection.locator, locator)
      )
        return;
      publishProjection(projection);
    };
    const unsubscribe =
      activeApi.onWorkspaceCanvasProjectionSignal((signal) => {
        if (opened) applyProjection(signal.projection);
      }) ?? null;
    setSnapshot({
      ...IDLE_SNAPSHOT,
      connectionPhase: "connecting",
      busy: true
    });
    void activeApi
      .openWorkspaceCanvasSession(locator)
      .then((projection) => {
        opened = true;
        applyProjection(projection);
      })
      .catch((error: unknown) => {
        if (!active || generation.current !== openedGeneration) return;
        setWorkspaceView(null);
        setSnapshot({
          ...IDLE_SNAPSHOT,
          lastError: error instanceof Error ? error.message : String(error)
        });
      });
    return () => {
      active = false;
      unsubscribe?.();
      void activeApi.closeWorkspaceCanvasSession?.(locator);
    };
  }, [input.api, input.locator, input.sessionConnected, publishProjection, setSnapshot]);

  const submit = useCallback(
    async (submitInput: WorkspaceCanvasSubmitInput): Promise<WorkspaceCanvasSubmitResult> => {
      const submittedGeneration = generation.current;
      const isCurrent = () =>
        activeAuthority.current === authority && generation.current === submittedGeneration;
      if (!isCurrent()) return RETIRED_SUBMIT_RESULT;
      if (!input.api || !input.locator) {
        return {
          status: "completed",
          ok: false,
          error: input.labels.notConnected,
          staleConflict: null
        };
      }
      if (snapshot.connectionPhase === "disconnected") {
        return { status: "completed", ok: false, error: null, staleConflict: null };
      }
      if (activeWorkspaceProjection?.readOnly) {
        return {
          status: "completed",
          ok: false,
          error: input.labels.notConnected,
          staleConflict: null
        };
      }
      const operationOwner = { isCurrent: submitInput.isOwnerCurrent };
      submitOwner.current = operationOwner;
      try {
        const projection = await input.api.submitWorkspaceCanvasCommand({
          locator: input.locator,
          intent: submitInput.intent
        });
        if (!isCurrent()) return RETIRED_SUBMIT_RESULT;
        const publicationError = publishProjection(projection);
        if (publicationError) {
          return { status: "completed", ok: false, error: publicationError, staleConflict: null };
        }
        const nextSnapshot = snapshotFromWorkspaceProjection(projection, input.labels, "connected");
        if (projection.status === "accepted") {
          return {
            status: "completed",
            ok: true,
            error: null,
            staleConflict: null,
            confirmedProjection: projection.replica,
            acceptedContentDigest: projection.acceptedCommand?.contentDigest
          };
        }
        return {
          status: "completed",
          ok: false,
          error: nextSnapshot.lastError,
          staleConflict: nextSnapshot.lastStaleConflict
        };
      } catch (error) {
        if (!isCurrent()) return RETIRED_SUBMIT_RESULT;
        const message = error instanceof Error ? error.message : String(error);
        if (submitInput.isOwnerCurrent?.() !== false) {
          setSnapshot((current) => ({ ...current, busy: false, lastError: message }));
        }
        return { status: "completed", ok: false, error: message, staleConflict: null };
      } finally {
        if (submitOwner.current === operationOwner) submitOwner.current = null;
      }
    },
    [
      input.api,
      input.labels,
      input.locator,
      authority,
      setSnapshot,
      publishProjection,
      snapshot.connectionPhase,
      activeWorkspaceProjection?.readOnly
    ]
  );

  const reconnect = useCallback(async () => {
    const reconnectedGeneration = generation.current;
    const isCurrent = () =>
      activeAuthority.current === authority && generation.current === reconnectedGeneration;
    if (!isCurrent()) return false;
    if (!input.api || !input.locator) {
      return false;
    }
    try {
      const projection = await input.api.reconnectWorkspaceCanvasSession(input.locator);
      if (!isCurrent() || !workspaceLocatorEquals(projection.locator, input.locator)) return false;
      return publishProjection(projection) === null && projection.status !== "rejected";
    } catch {
      return false;
    }
  }, [authority, input.api, input.locator, publishProjection]);

  const readProjection = useCallback(
    () =>
      publishedProjection.current?.authority === authority
        ? publishedProjection.current.projection.replica
        : null,
    [authority]
  );
  const replica = activeWorkspaceProjection?.replica ?? null;
  const projection = useMemo(
    () =>
      snapshot.connectionPhase === "disconnected" && replica
        ? { ...replica, canEdit: false, optimisticOperationIds: [] }
        : replica,
    [replica, snapshot.connectionPhase]
  );

  const sessionAuthority = useMemo(
    () => ({
      authority,
      readOnly: activeWorkspaceProjection?.readOnly,
      authorityId: replica?.authorityId,
      canEdit: replica?.canEdit
    }),
    [authority, activeWorkspaceProjection?.readOnly, replica?.authorityId, replica?.canEdit]
  );

  return useMemo(
    () => ({
      sessionAuthority,
      snapshot,
      projection,
      projectionStatus: activeWorkspaceProjection?.status ?? null,
      initialRuntimeAvailability: input.sessionConnected
        ? (activeWorkspaceProjection?.initialRuntimeAvailability ?? null)
        : null,
      submit,
      reconnect,
      readProjection
    }),
    [
      input.sessionConnected,
      sessionAuthority,
      projection,
      reconnect,
      readProjection,
      snapshot,
      submit,
      activeWorkspaceProjection?.initialRuntimeAvailability,
      activeWorkspaceProjection?.status
    ]
  );
}
