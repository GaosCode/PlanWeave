import { useMemo } from "react";
import type { CanvasCommandIntent } from "@planweave-ai/collaboration-protocol/canvas/commands";
import type { CollaborationCanvasBindingReplicaProjection } from "../../shared/canvasReplicaIpc";
import type { WorkspaceCanvasLocator } from "../../shared/canvasLocator";
import type { PlanWeaveCollaborationApi } from "../../shared/collaboration";
import type { WorkspaceCanvasProjectionStatus } from "../../shared/workspaceCanvasProjection";
import type { CanvasRuntimeAvailability } from "@planweave-ai/collaboration-protocol/canvas/runtime-availability";
import { collaborationBridge } from "../bridge";
import type {
  WorkspaceCanvasCommandLabels,
  WorkspaceCanvasCommandSnapshot
} from "../collaboration/workspaceCanvasCommandView";
import type { createTranslator } from "../i18n";
import {
  useWorkspaceLayoutIntents,
  type WorkspaceLayoutIntents
} from "./useWorkspaceLayoutIntents";
import { useWorkspaceCanvasSession } from "./useWorkspaceCanvasSession";

export type WorkspaceCanvasCommandBridge = Pick<
  PlanWeaveCollaborationApi,
  | "openWorkspaceCanvasSession"
  | "submitWorkspaceCanvasCommand"
  | "reconnectWorkspaceCanvasSession"
  | "closeWorkspaceCanvasSession"
  | "onWorkspaceCanvasProjectionSignal"
>;

export type WorkspaceCanvasSubmitResult =
  | {
      status: "completed";
      ok: true;
      error: null;
      staleConflict: null;
      confirmedProjection: CollaborationCanvasBindingReplicaProjection;
      acceptedContentDigest?: string;
    }
  | {
      status: "completed";
      ok: false;
      error: string | null;
      staleConflict: WorkspaceCanvasCommandSnapshot["lastStaleConflict"];
    }
  | {
      status: "retired";
      ok: false;
      error: null;
      staleConflict: null;
    };

export type WorkspaceCanvasSubmitInput = {
  intent: CanvasCommandIntent;
  isOwnerCurrent?: () => boolean;
};

export type WorkspaceCanvasCommandsResult = WorkspaceLayoutIntents & {
  sessionAuthority: object;
  /** Workspace authority always routes durable mutations through the Server command session. */
  enabled: boolean;
  snapshot: WorkspaceCanvasCommandSnapshot;
  projection: CollaborationCanvasBindingReplicaProjection | null;
  projectionStatus: WorkspaceCanvasProjectionStatus | null;
  initialRuntimeAvailability: CanvasRuntimeAvailability | null;
  offline: boolean;
  submit: (input: WorkspaceCanvasSubmitInput) => Promise<WorkspaceCanvasSubmitResult>;
  reconnect: () => Promise<boolean>;
};

/** Workspace-only durable command gateway. Local Canvas never enters this hook's command path. */
export function useWorkspaceCanvasCommands(input: {
  authorityKey: string;
  locator: WorkspaceCanvasLocator | null;
  sessionConnected: boolean;
  t: ReturnType<typeof createTranslator>;
  api?: WorkspaceCanvasCommandBridge | null;
}): WorkspaceCanvasCommandsResult {
  const api = input.api === undefined ? collaborationBridge : input.api;
  const labels = useMemo<WorkspaceCanvasCommandLabels>(
    () => ({
      staleRevision: (expected, authoritative) =>
        input
          .t("canvasCommandStaleRevision")
          .replace("{expected}", String(expected))
          .replace("{authoritative}", String(authoritative)),
      rejected: (code) => input.t("canvasCommandRejected").replace("{code}", code),
      reconnectFailed: (code) => input.t("canvasCommandReconnectFailed").replace("{code}", code),
      notConnected: input.t("canvasCommandNotConnected")
    }),
    [input.t]
  );
  const session = useWorkspaceCanvasSession({
    api,
    authorityKey: input.authorityKey,
    labels,
    locator: input.locator,
    sessionConnected: input.sessionConnected
  });

  const layoutIntents = useWorkspaceLayoutIntents(session);

  return useMemo(
    () => ({
      ...layoutIntents,
      sessionAuthority: session.sessionAuthority,
      enabled: input.locator !== null,
      snapshot: session.snapshot,
      projection: session.projection,
      projectionStatus: session.projectionStatus,
      initialRuntimeAvailability: session.initialRuntimeAvailability,
      offline:
        input.locator !== null &&
        (!input.sessionConnected || session.snapshot.connectionPhase === "disconnected"),
      submit: session.submit,
      reconnect: session.reconnect
    }),
    [input.locator, input.sessionConnected, session, layoutIntents]
  );
}
