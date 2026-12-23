import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { remoteHumanExecutionActionCommandSchema } from "@planweave-ai/collaboration-protocol/remote-run";
import {
  hasSettledOwnerRetry,
  recordOwnerSettlement,
  writeBackOwnerCanvasExecution,
  obsoleteOwnerRetry,
  type OwnerLocalWritebackContext
} from "./workspaceExecutionOwnerWriteback.js";
import {
  WorkspaceExecutionCoordinator,
  createRemoteWorkspaceExecutionAdapter,
  createWorkspaceAuthorityBindingResolver,
  projectWorkspaceExecutionCoordinatorView,
  type RemoteWorkspaceAuthorityBinding,
  type ValidatedWorkspaceAuthorityBinding,
  type WorkspaceCanvasRemoteAuthorityBinding,
  type WorkspaceExecutionCoordinatorView,
  type WorkspaceExecutionSessionRecord,
  type WorkspaceExecutionRequest,
  type WorkspaceExecutionSessionStorage,
  type RemoteBlockRuntimePort
} from "@planweave-ai/runtime";
import type {
  DesktopWorkspaceExecutionCancellationRecovery,
  DesktopWorkspaceExecutionStartCancellationInput,
  DesktopWorkspaceExecutionCancelInput,
  DesktopWorkspaceExecutionFollowInput,
  DesktopWorkspaceExecutionRespondInput,
  DesktopWorkspaceExecutionResumeInput,
  DesktopWorkspaceExecutionResumeResult,
  DesktopWorkspaceExecutionStartInput
} from "../shared/workspaceExecution.js";
import type { WorkspaceCanvasLocator } from "../shared/canvasLocator.js";
import { CollaborationService } from "./collaboration/collaborationService.js";
import type { CollaborationClient } from "./collaboration/CollaborationClient.js";
import { desktopHomePaths } from "./planweaveHomePaths.js";
import type { OperatorControlService } from "./operatorControl/operatorControlService.js";
import { DesktopWorkspaceExecutionSessionRepository } from "./workspaceExecutionDesktopSessionRepository.js";
import {
  ownerSessionStorage,
  withOwnerCanvasExistingExecutionCoordinator,
  withOwnerCanvasExecutionCoordinator,
  type OwnerCanvasRemoteOperations
} from "./workspaceExecutionOwnerCanvas.js";

import {
  WorkspaceExecutionStartIntents,
  workspaceStartDispatchKey
} from "./workspaceExecutionStartIntents.js";

import { safeWorkspaceExecutionErrorCode } from "./workspaceExecutionIpcResult.js";
type PendingOwnerRetries = NonNullable<
  DesktopWorkspaceExecutionCancellationRecovery["pendingOwnerRetries"]
>;
type RemoteBinding = ValidatedWorkspaceAuthorityBinding & RemoteWorkspaceAuthorityBinding;
type WorkspaceRemoteBinding = ValidatedWorkspaceAuthorityBinding &
  WorkspaceCanvasRemoteAuthorityBinding;
type OwnerCanvasExecutionInput = Extract<
  DesktopWorkspaceExecutionStartInput,
  { locator: { kind: "owner_canvas" } }
>;
type WorkspaceCanvasExecutionInput = Extract<
  DesktopWorkspaceExecutionStartInput,
  { locator: { kind: "workspace" } }
>;
type RemoteOperationsCancellationPort =
  | Pick<
      ReturnType<CollaborationClient["remoteOperations"]>,
      "executeRemoteOperationAction" | "observeRemoteOperation"
    >
  | OwnerCanvasRemoteOperations;
type WorkspaceExecutionCancelOutcome = "already_terminal" | "remote_terminal" | "cancelled";

function isOwnerCanvasExecutionInput(
  input: DesktopWorkspaceExecutionStartInput
): input is OwnerCanvasExecutionInput {
  return input.locator.kind === "owner_canvas";
}

function requireWorkspaceRemoteBinding(binding: RemoteBinding): WorkspaceRemoteBinding {
  if (!("workspaceId" in binding)) {
    throw new Error("workspace_execution_authority_kind_mismatch");
  }
  return binding;
}

function assertCancellationViewIdentity(
  view: {
    handle: WorkspaceExecutionCoordinatorView["handle"];
    session: Pick<WorkspaceExecutionSessionRecord, "sessionId" | "phase">;
  },
  expected: NonNullable<DesktopWorkspaceExecutionCancelInput["expectedRemoteHandle"]>
): void {
  if (
    view.handle.target !== "remote" ||
    view.session.sessionId !== expected.runSessionId ||
    view.handle.authorityBindingId !== expected.authorityBindingId ||
    view.handle.operationId !== expected.operationId ||
    view.handle.dispatchId !== expected.dispatchId ||
    view.handle.executionAttemptId !== expected.executionAttemptId ||
    (!["completed", "failed", "stopped"].includes(view.session.phase) &&
      view.handle.leaseId !== expected.leaseId)
  )
    throw new Error("workspace_execution_cancel_identity_mismatch");
}

export async function cancelActiveWorkspaceExecution(input: {
  current: WorkspaceExecutionCoordinatorView;
  actionId: string;
  reason: string;
  remoteOperations: RemoteOperationsCancellationPort;
  expectedRemoteHandle?: DesktopWorkspaceExecutionCancelInput["expectedRemoteHandle"];
}): Promise<WorkspaceExecutionCancelOutcome> {
  if (["completed", "failed", "stopped"].includes(input.current.session.phase)) {
    return "already_terminal";
  }
  if (input.current.handle.target !== "remote") {
    throw new Error("workspace_execution_remote_handle_required");
  }
  const handle = input.expectedRemoteHandle ?? input.current.handle;
  const observation = await input.remoteOperations.observeRemoteOperation(handle.operationId);
  const terminal = ["completed", "failed", "cancelled"].includes(observation.state);
  if (
    (input.expectedRemoteHandle || !terminal) &&
    (observation.operationId !== handle.operationId ||
      observation.dispatchId !== handle.dispatchId ||
      observation.executionAttemptId !== handle.executionAttemptId)
  )
    throw new Error("workspace_execution_cancel_identity_mismatch");
  if (terminal) {
    return "remote_terminal";
  }
  if (
    // Pinned retries replay the original command; Server owns action deduplication and CAS.
    (!input.expectedRemoteHandle &&
      observation.attempt.stateVersion !== handle.attemptStateVersion) ||
    observation.attempt.leaseId !== handle.leaseId ||
    handle.leaseId === null
  ) {
    throw new Error("workspace_execution_cancel_identity_mismatch");
  }
  await input.remoteOperations.executeRemoteOperationAction(
    handle.operationId,
    remoteHumanExecutionActionCommandSchema.parse({
      kind: "cancel",
      actionId: input.actionId,
      operationId: handle.operationId,
      dispatchId: handle.dispatchId,
      executionAttemptId: handle.executionAttemptId,
      expectedAttemptVersion: handle.attemptStateVersion,
      leaseId: handle.leaseId,
      reason: input.reason
    })
  );
  return "cancelled";
}

export async function cancelWorkspaceExecutionSession(input: {
  follow(): Promise<WorkspaceExecutionCoordinatorView>;
  actionId: string;
  reason: string;
  remoteOperations: RemoteOperationsCancellationPort;
  expectedRemoteHandle?: DesktopWorkspaceExecutionCancelInput["expectedRemoteHandle"];
}): Promise<WorkspaceExecutionCoordinatorView> {
  const current = await input.follow();
  const expected = input.expectedRemoteHandle;
  if (expected) assertCancellationViewIdentity(current, expected);
  const outcome = await cancelActiveWorkspaceExecution({
    current,
    expectedRemoteHandle: expected,
    actionId: input.actionId,
    reason: input.reason,
    remoteOperations: input.remoteOperations
  });
  const final = outcome === "already_terminal" ? current : await input.follow();
  if (expected) assertCancellationViewIdentity(final, expected);
  return final;
}

function namespaceFor(input: {
  profileId: string;
  serverOrigin: string;
  workspaceId: string;
  projectId: string;
  canvasId: string;
}): WorkspaceExecutionSessionStorage {
  const canonical = JSON.stringify([
    input.profileId,
    input.serverOrigin,
    input.workspaceId,
    input.projectId,
    input.canvasId
  ]);
  return {
    kind: "namespace",
    namespace: `wxs:sha256:${createHash("sha256").update(canonical).digest("hex")}`
  };
}

function requestFor(
  input: Extract<DesktopWorkspaceExecutionStartInput, { locator: { kind: "workspace" } }>,
  serverOrigin: string
) {
  return {
    authority: {
      kind: "workspace_canvas",
      contentAuthority: { kind: "server_canvas" },
      connectionProfileId: input.locator.connectionProfileId,
      serverOrigin,
      workspaceId: input.locator.workspaceId,
      projectId: input.locator.projectId,
      canvasId: input.locator.canvasId
    },
    scope: { kind: "block", blockRef: input.blockRef },
    trigger: "desktop",
    target: { policy: "remote", agentEndpointId: input.agentEndpointId },
    effectiveExecutor: input.effectiveExecutor,
    eventFormat: "execution-v1"
  } satisfies WorkspaceExecutionRequest;
}

export class WorkspaceExecutionDesktopService {
  private readonly sessions: DesktopWorkspaceExecutionSessionRepository;
  private readonly starts: WorkspaceExecutionStartIntents;

  constructor(
    private readonly collaboration: CollaborationService,
    private readonly operatorControl: Pick<OperatorControlService, "withExecutionProfile">,
    sessionsRoot = join(desktopHomePaths().collaborationDir, "workspace-execution")
  ) {
    this.sessions = new DesktopWorkspaceExecutionSessionRepository(sessionsRoot);
    this.starts = new WorkspaceExecutionStartIntents(sessionsRoot);
  }

  async start(input: DesktopWorkspaceExecutionStartInput) {
    let admitted:
      | {
          storage: WorkspaceExecutionSessionStorage;
          owner: WorkspaceExecutionStartIntents["owner"];
        }
      | undefined;
    let sessionId: string | undefined;
    const startRequestId = input.startRequestId;
    if (startRequestId) {
      const admission = await this.withCancellationStorage(input.locator, (storage) =>
        this.sessions.withMutation(storage, async () => {
          const existing = await this.starts.read(input);
          if (!existing) {
            await this.starts.write({
              input,
              settled: false,
              owner: this.starts.owner,
              cancellation: null,
              cancellationConfirmed: false
            });
            return {
              admitted: true as const,
              storage,
              owner: this.starts.owner,
              sessionId: undefined
            };
          }
          if (existing.cancellation) throw new Error("workspace_execution_cancel_unconfirmed");
          const listed = await this.sessions.list(storage);
          if (listed.diagnostics.length) throw new Error("workspace_execution_resume_mismatch");
          const matches = listed.sessions.filter(
            (session) =>
              session.workspaceExecution?.dispatchIntent?.idempotencyKey ===
              workspaceStartDispatchKey(startRequestId)
          );
          if (matches.length !== 1) throw new Error("workspace_execution_start_unconfirmed");
          return { admitted: false as const, sessionId: matches[0].sessionId };
        })
      );
      if (admission.admitted) admitted = admission;
      sessionId = admission.sessionId;
    }
    try {
      return await this.withRequestCoordinator(
        async ({ coordinator, request, remoteOperations, localRuntime, retry }) => {
          const view = projectWorkspaceExecutionCoordinatorView(
            await coordinator.execute(
              request,
              undefined,
              input.startRequestId ? workspaceStartDispatchKey(input.startRequestId) : undefined
            )
          );
          if (localRuntime && request.authority.kind === "owner_canvas") {
            await this.writeBackOwner(input, {
              request: request as OwnerLocalWritebackContext["request"],
              view,
              runtime: localRuntime,
              retry,
              remoteOperations: remoteOperations as OwnerCanvasRemoteOperations
            });
          }
          return view;
        },
        sessionId ? { ...input, sessionId } : input
      );
    } finally {
      if (admitted) {
        const { storage, owner } = admitted;
        await this.sessions.withMutation(storage, async () => {
          const intent = await this.starts.read(input);
          if (!intent || !isDeepStrictEqual(intent.owner, owner))
            throw new Error("workspace_execution_resume_mismatch");
          await this.starts.write({ ...intent, settled: true });
        });
      }
    }
  }

  async cancelStart(command: DesktopWorkspaceExecutionStartCancellationInput) {
    const input = { ...command.input, startRequestId: command.startRequestId };
    const pending = await this.withCancellationStorage(input.locator, (storage) =>
      this.sessions.withMutation(storage, async () => {
        const stored = (await this.starts.read(input)) ?? {
          input,
          // The admission lock seals this ID before any later start can acquire ownership.
          settled: true,
          cancellationConfirmed: false,
          cancellation: null
        };
        const cancellation = stored.cancellation ?? { ...command, input };
        if (cancellation.reason !== command.reason)
          throw new Error("workspace_execution_cancel_identity_mismatch");
        await this.starts.write({ ...stored, cancellation });
        // Read sessions after proving the owner ended: it may persist a dispatch before exiting.
        const settled = stored.settled || this.starts.ownerHasEnded(stored);
        const listed = await this.sessions.list(storage);
        if (listed.diagnostics.length) throw new Error("workspace_execution_resume_mismatch");
        const matches = listed.sessions.filter(
          (session) =>
            session.workspaceExecution?.dispatchIntent?.idempotencyKey ===
            workspaceStartDispatchKey(command.startRequestId)
        );
        if (matches.length > 1) throw new Error("workspace_execution_resume_mismatch");
        const session = matches[0];
        const declined =
          session?.phase === "failed" &&
          session.error === WorkspaceExecutionCoordinator.dispatchDeclined &&
          !session.workspaceExecution?.handle;
        return { cancellation, session: declined ? undefined : session, settled };
      })
    );
    let confirmed = false;
    const { session } = pending;
    if (!session) confirmed = pending.settled;
    else {
      const recovered = await this.withRequestCoordinator(
        async ({ coordinator, request }) =>
          coordinator.recoverForCancellation(request, session.sessionId),
        { ...input, sessionId: session.sessionId }
      );
      if (recovered) {
        const cancelled = await this.cancel({
          ...input,
          sessionId: session.sessionId,
          actionId: pending.cancellation.actionId,
          reason: pending.cancellation.reason,
          expectedRemoteHandle: recovered.handle.target === "remote" ? recovered.handle : undefined
        });
        confirmed = ["completed", "failed", "stopped"].includes(cancelled.session.phase);
      }
    }
    if (confirmed)
      await this.withCancellationStorage(input.locator, (storage) =>
        this.sessions.withMutation(storage, async () => {
          const current = await this.starts.read(input);
          if (current) await this.starts.write({ ...current, cancellationConfirmed: true });
        })
      );
    return { version: "planweave.workspace-start-cancellation/v1" as const, confirmed };
  }

  follow(input: DesktopWorkspaceExecutionFollowInput) {
    if ("operationId" in input) {
      return this.withExistingOperationCoordinator(
        input.locator,
        input.blockRef,
        input.operationId,
        async (coordinator, request) =>
          projectWorkspaceExecutionCoordinatorView(
            await coordinator.observeExisting({
              ...request,
              operationId: input.operationId,
              evidenceCursor: input.evidenceCursor
            })
          )
      );
    }
    return this.withRequestCoordinator(
      async ({ coordinator, request, remoteOperations, localRuntime, retry }) => {
        const view = projectWorkspaceExecutionCoordinatorView(
          await coordinator.follow(request, input.sessionId)
        );
        if (localRuntime && request.authority.kind === "owner_canvas") {
          await this.writeBackOwner(input, {
            request: request as OwnerLocalWritebackContext["request"],
            view,
            runtime: localRuntime,
            retry,
            remoteOperations: remoteOperations as OwnerCanvasRemoteOperations
          });
        }
        return view;
      },
      input
    );
  }

  resume(
    input: DesktopWorkspaceExecutionResumeInput
  ): Promise<DesktopWorkspaceExecutionResumeResult> {
    const expected = input.expectedRemoteHandle;
    return this.withExistingOperationCoordinator(
      input.locator,
      input.blockRef,
      expected.operationId,
      async (coordinator, request) => {
        const receipt = await coordinator.resume({
          request,
          sessionId: expected.runSessionId,
          expectedRemoteHandle: expected,
          mode: input.mode
        });
        if (!receipt) return { state: "not_recorded" };
        if (receipt.state === "recorded") return { state: receipt.state };
        if (receipt.state === "rejected") {
          if (!receipt.rejectionCode) throw new Error("remote_resume_receipt_identity_mismatch");
          return { state: receipt.state, rejectionCode: receipt.rejectionCode };
        }
        return { state: receipt.state, leaseId: receipt.leaseId };
      }
    );
  }

  private withExistingOperationCoordinator<T>(
    locator: DesktopWorkspaceExecutionStartInput["locator"],
    blockRef: string,
    operationId: string,
    operation: (
      coordinator: WorkspaceExecutionCoordinator,
      request: Pick<WorkspaceExecutionRequest, "authority" | "scope">
    ) => Promise<T>
  ): Promise<T> {
    const scope = { kind: "block", blockRef } as const;
    if (locator.kind === "owner_canvas") {
      return withOwnerCanvasExistingExecutionCoordinator({
        blockRef,
        locator,
        operationId,
        operatorControl: this.operatorControl,
        sessions: this.sessions,
        operation: ({ coordinator, expected, serverOrigin }) =>
          operation(coordinator, {
            authority: {
              kind: "owner_canvas",
              packageWorkspace: locator.projectRoot,
              expected,
              connectionProfileId: locator.operatorProfileId,
              serverOrigin,
              humanPrincipalId: locator.humanPrincipalId,
              projectId: locator.projectId,
              canvasId: locator.canvasId
            },
            scope
          })
      });
    }
    return this.withBoundCoordinator(locator, ({ coordinator, serverOrigin }) =>
      operation(coordinator, {
        authority: {
          kind: "workspace_canvas",
          contentAuthority: { kind: "server_canvas" },
          connectionProfileId: locator.connectionProfileId,
          serverOrigin,
          workspaceId: locator.workspaceId,
          projectId: locator.projectId,
          canvasId: locator.canvasId
        },
        scope
      })
    );
  }

  respond(input: DesktopWorkspaceExecutionRespondInput) {
    return this.withRequestCoordinator(
      async ({ coordinator, request, remoteOperations, localRuntime, retry }) => {
        await coordinator.respond({
          request,
          sessionId: input.sessionId,
          response: input.response
        });
        const view = projectWorkspaceExecutionCoordinatorView(
          await coordinator.follow(request, input.sessionId)
        );
        if (localRuntime && request.authority.kind === "owner_canvas") {
          await this.writeBackOwner(input, {
            request: request as OwnerLocalWritebackContext["request"],
            view,
            runtime: localRuntime,
            retry,
            remoteOperations: remoteOperations as OwnerCanvasRemoteOperations
          });
        }
        return view;
      },
      input
    );
  }

  private withCancellationStorage<T>(
    locator: DesktopWorkspaceExecutionStartInput["locator"],
    operation: (storage: WorkspaceExecutionSessionStorage) => Promise<T>
  ): Promise<T> {
    if (locator.kind === "owner_canvas") return operation(ownerSessionStorage(locator));
    return this.withBoundCoordinator(locator, ({ serverOrigin }) =>
      operation(
        namespaceFor({
          profileId: locator.connectionProfileId,
          serverOrigin,
          workspaceId: locator.workspaceId,
          projectId: locator.projectId,
          canvasId: locator.canvasId
        })
      )
    );
  }

  private readonly recovering = new Map<string, Promise<PendingOwnerRetries>>();

  private async recoverOwnerRetries(
    storage: WorkspaceExecutionSessionStorage,
    locator: OwnerCanvasExecutionInput["locator"]
  ) {
    const key = JSON.stringify(storage);
    const current = this.recovering.get(key);
    if (current) return current;
    const recovery = this.resumeOwnerRetries(storage, locator);
    this.recovering.set(key, recovery);
    try {
      return await recovery;
    } finally {
      this.recovering.delete(key);
    }
  }

  private writeBackOwner(
    input: DesktopWorkspaceExecutionStartInput,
    context: OwnerLocalWritebackContext
  ) {
    return writeBackOwnerCanvasExecution(context, input, this.starts, this.sessions);
  }

  private async resumeOwnerRetries(
    storage: WorkspaceExecutionSessionStorage,
    locator: OwnerCanvasExecutionInput["locator"]
  ) {
    const candidates = await this.sessions.withMutation(storage, async () => {
      const records = (await this.starts.list(locator)).filter(
        (record) =>
          "retry" in record.input &&
          record.input.retry &&
          !record.cancellationConfirmed &&
          this.starts.ownerHasEnded(record)
      );
      if (!records.length) return [];
      const listed = await this.sessions.list(storage);
      if (listed.diagnostics.length) throw new Error("workspace_execution_resume_mismatch");
      return records.flatMap((record) => {
        const input = record.input;
        if (!isOwnerCanvasExecutionInput(input) || !input.retry || !input.startRequestId)
          throw new Error("workspace_execution_resume_mismatch");
        const key = workspaceStartDispatchKey(input.startRequestId);
        const matches = listed.sessions.filter(
          (s) => s.workspaceExecution?.dispatchIntent?.idempotencyKey === key
        );
        if (matches.length > 1) throw new Error("workspace_execution_resume_mismatch");
        const session = matches[0];
        if (
          !session ||
          (session.phase === "failed" &&
            session.error === WorkspaceExecutionCoordinator.dispatchDeclined &&
            !session.workspaceExecution?.handle)
        )
          return [];
        if (
          session.workspaceExecution?.dispatchIntent?.agentEndpointId !== input.agentEndpointId ||
          session.scope.kind !== "block" ||
          session.scope.blockRef !== input.blockRef
        )
          throw new Error("workspace_execution_resume_mismatch");
        return [
          {
            input,
            session,
            startRequestId: input.startRequestId,
            cancellation: record.cancellation,
            ownerSettlement: record.ownerSettlement
          }
        ];
      });
    });
    const pending: PendingOwnerRetries = [];
    for (const { input, session, startRequestId, cancellation, ownerSettlement } of candidates) {
      if (cancellation) {
        await this.cancelStart(cancellation);
        continue;
      }
      if (session.workspaceExecution?.cancellationIntent) continue;
      const canProceed = (stateVersion: number) =>
        this.sessions.withMutation(storage, async () => {
          const record = await this.starts.read(input);
          const latest = (await this.sessions.get(storage, session.sessionId)).session;
          if (!record || !this.starts.ownerHasEnded(record) || latest.stateVersion !== stateVersion)
            throw new Error("workspace_execution_resume_mismatch");
          return !record.cancellation && !latest.workspaceExecution?.cancellationIntent;
        });
      let cancel: boolean;
      try {
        if (await hasSettledOwnerRetry(input, session, ownerSettlement)) {
          if (await canProceed(session.stateVersion)) {
            await this.starts.ownerRetryForSession(
              input,
              session.workspaceExecution?.dispatchIntent?.idempotencyKey
            );
            const handle = session.workspaceExecution?.handle;
            if (!ownerSettlement && handle)
              await recordOwnerSettlement(this.starts, this.sessions, input, session, handle);
          }
          continue;
        }
        cancel = await withOwnerCanvasExecutionCoordinator({
          requestInput: input,
          starts: this.starts,
          operatorControl: this.operatorControl,
          sessions: this.sessions,
          sessionId: session.sessionId,
          operation: async ({ coordinator, request, retry, localRuntime, remoteOperations }) => {
            if (!retry || request.authority.kind !== "owner_canvas")
              throw new Error("workspace_execution_resume_mismatch");
            const handle = session.workspaceExecution?.handle;
            const result =
              handle?.target === "remote" &&
              ["completed", "failed", "stopped"].includes(session.phase)
                ? { session, handle, events: [] }
                : await coordinator.recoverForCancellation(request, session.sessionId);
            if (!result) throw new Error("workspace_execution_start_unconfirmed");
            const view = projectWorkspaceExecutionCoordinatorView(result);
            const terminal = ["completed", "failed", "stopped"].includes(view.session.phase);
            if (!(await canProceed(view.session.stateVersion))) return false;
            try {
              await this.writeBackOwner(input, {
                request: request as OwnerLocalWritebackContext["request"],
                retry,
                recovering: true,
                view,
                runtime: localRuntime,
                remoteOperations
              });
            } catch (error) {
              if (!obsoleteOwnerRetry(error)) throw error;
              return !terminal;
            }
            if (!terminal) pending.push({ blockRef: input.blockRef, error: null });
            return false;
          }
        });
      } catch (error) {
        pending.push({ blockRef: input.blockRef, error: safeWorkspaceExecutionErrorCode(error) });
        continue;
      }
      if (cancel)
        await this.cancelStart({
          input,
          startRequestId,
          actionId: randomUUID(),
          reason: "Desktop Auto Run stop requested."
        });
    }
    return pending;
  }

  recoverCancellations(input: {
    locator: DesktopWorkspaceExecutionStartInput["locator"];
  }): Promise<DesktopWorkspaceExecutionCancellationRecovery> {
    return this.withCancellationStorage(input.locator, async (storage) => {
      const pendingOwnerRetries =
        input.locator.kind === "owner_canvas"
          ? await this.recoverOwnerRetries(storage, input.locator)
          : [];
      const { listed, starts } = await this.sessions.withMutation(storage, async () => ({
        listed: await this.sessions.list(storage),
        starts: (await this.starts.list(input.locator)).flatMap((record) =>
          record.cancellation && !record.cancellationConfirmed ? [record.cancellation] : []
        )
      }));
      const startKeys = new Set(
        starts.map((start) => workspaceStartDispatchKey(start.startRequestId))
      );
      return {
        version: "planweave.workspace-cancellation-recovery/v1",
        starts,
        ...(pendingOwnerRetries.length ? { pendingOwnerRetries } : {}),
        sessions: listed.sessions.flatMap((session) => {
          const intent = session.workspaceExecution?.cancellationIntent;
          return intent &&
            session.scope.kind === "block" &&
            !startKeys.has(session.workspaceExecution?.dispatchIntent?.idempotencyKey ?? "")
            ? [{ sessionId: session.sessionId, blockRef: session.scope.blockRef, intent }]
            : [];
        })
      };
    });
  }

  private async persistCancellationIntent(
    input: DesktopWorkspaceExecutionCancelInput,
    confirmed: boolean,
    replacement?: NonNullable<DesktopWorkspaceExecutionCancelInput["expectedRemoteHandle"]>
  ): Promise<DesktopWorkspaceExecutionCancelInput> {
    const expected = input.expectedRemoteHandle;
    if (!expected) return input;
    return this.withCancellationStorage(input.locator, (storage) =>
      this.sessions.withMutation(storage, async () => {
        const session = (await this.sessions.get(storage, input.sessionId)).session;
        const state = session.workspaceExecution;
        if (!state || !state.handle || state.binding.bindingId !== expected.authorityBindingId)
          throw new Error("workspace_execution_cancel_identity_mismatch");
        assertCancellationViewIdentity({ session, handle: state.handle }, expected);
        const requestedIntent = {
          actionId: input.actionId,
          reason: input.reason,
          expectedRemoteHandle: expected,
          effectiveExecutor: input.effectiveExecutor
        };
        if (
          (confirmed && !state.cancellationIntent) ||
          (state.cancellationIntent &&
            (state.cancellationIntent.reason !== requestedIntent.reason ||
              !isDeepStrictEqual(
                state.cancellationIntent.effectiveExecutor,
                requestedIntent.effectiveExecutor
              )))
        )
          throw new Error("workspace_execution_cancel_identity_mismatch");
        const intent = state.cancellationIntent ?? requestedIntent;
        assertCancellationViewIdentity(
          { session: { ...session, phase: "running" }, handle: intent.expectedRemoteHandle },
          expected
        );
        if (confirmed && !isDeepStrictEqual(intent, requestedIntent))
          throw new Error("workspace_execution_cancel_identity_mismatch");
        let executableIntent = intent;
        if (replacement && isDeepStrictEqual(intent, requestedIntent)) {
          assertCancellationViewIdentity(
            { session: { ...session, phase: "running" }, handle: replacement },
            expected
          );
          if (
            replacement.attemptStateVersion === null ||
            expected.attemptStateVersion === null ||
            replacement.attemptStateVersion <= expected.attemptStateVersion
          )
            throw new Error("workspace_execution_cancel_version_not_advanced");
          executableIntent = {
            ...intent,
            actionId: randomUUID(),
            expectedRemoteHandle: replacement
          };
        }
        const next = { ...state };
        if (confirmed) delete next.cancellationIntent;
        else next.cancellationIntent = executableIntent;
        await this.sessions.update(
          storage,
          input.sessionId,
          { workspaceExecution: next },
          { expectedStateVersion: session.stateVersion }
        );
        return { ...input, ...executableIntent };
      })
    );
  }

  async cancel(input: DesktopWorkspaceExecutionCancelInput) {
    const cancellation = await this.persistCancellationIntent(input, false);
    const result = await this.withRequestCoordinator(
      async ({ coordinator, request, remoteOperations, localRuntime, retry }) => {
        const follow = async () =>
          projectWorkspaceExecutionCoordinatorView(
            await coordinator.follow(request, input.sessionId)
          );
        let view: WorkspaceExecutionCoordinatorView;
        try {
          view = await cancelWorkspaceExecutionSession({
            follow,
            actionId: cancellation.actionId,
            reason: cancellation.reason,
            expectedRemoteHandle: cancellation.expectedRemoteHandle,
            remoteOperations
          });
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "remote_action_attempt_version_conflict" &&
            cancellation.expectedRemoteHandle
          ) {
            const expected = cancellation.expectedRemoteHandle;
            const observed = await remoteOperations.observeRemoteOperation(expected.operationId);
            if (
              observed.operationId !== expected.operationId ||
              observed.dispatchId !== expected.dispatchId ||
              observed.executionAttemptId !== expected.executionAttemptId ||
              observed.attempt.leaseId !== expected.leaseId
            )
              throw new Error("workspace_execution_cancel_identity_mismatch");
            const current = await follow();
            assertCancellationViewIdentity(current, cancellation.expectedRemoteHandle);
            if (current.handle.target !== "remote")
              throw new Error("workspace_execution_remote_handle_required");
            await this.persistCancellationIntent(cancellation, false, {
              ...current.handle,
              attemptStateVersion: observed.attempt.stateVersion
            });
          }
          throw error;
        }
        if (localRuntime && request.authority.kind === "owner_canvas") {
          try {
            await this.writeBackOwner(input, {
              request: request as OwnerLocalWritebackContext["request"],
              view,
              runtime: localRuntime,
              retry,
              remoteOperations: remoteOperations as OwnerCanvasRemoteOperations
            });
          } catch (error) {
            if (!retry || !obsoleteOwnerRetry(error)) throw error;
          }
        }
        return view;
      },
      cancellation
    );
    if (["completed", "failed", "stopped"].includes(result.session.phase))
      await this.persistCancellationIntent(cancellation, true);
    return result;
  }

  private withRequestCoordinator<T>(
    operation: (context: {
      coordinator: WorkspaceExecutionCoordinator;
      request: WorkspaceExecutionRequest;
      remoteOperations: RemoteOperationsCancellationPort;
      localRuntime?: RemoteBlockRuntimePort;
      retry?: OwnerCanvasExecutionInput["retry"];
    }) => Promise<T>,
    input: DesktopWorkspaceExecutionStartInput & { sessionId?: string }
  ): Promise<T> {
    if (isOwnerCanvasExecutionInput(input)) {
      return withOwnerCanvasExecutionCoordinator({
        requestInput: input,
        starts: this.starts,
        operatorControl: this.operatorControl,
        sessions: this.sessions,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        operation
      });
    }
    const workspaceInput: WorkspaceCanvasExecutionInput = input;
    return this.withBoundCoordinator(
      workspaceInput.locator,
      ({ coordinator, client, serverOrigin }) =>
        operation({
          coordinator,
          request: requestFor(workspaceInput, serverOrigin),
          remoteOperations: client.remoteOperations()
        })
    );
  }

  private withBoundCoordinator<T>(
    locator: WorkspaceCanvasLocator,
    operation: (context: {
      coordinator: WorkspaceExecutionCoordinator;
      client: CollaborationClient;
      serverOrigin: string;
    }) => Promise<T>
  ): Promise<T> {
    return this.collaboration.withWorkspaceExecutionClient(locator, async (client) => {
      const serverOrigin = new URL(client.connectionProfile.serverBaseUrl).origin;
      const remote = client.remoteOperations();
      const workAuthority = {
        ensure: ({ binding }: { binding: RemoteBinding }, signal?: AbortSignal) =>
          client.getWorkAuthority(
            {
              kind: "block",
              workspaceId: locator.workspaceId,
              projectId: locator.projectId,
              canvasId: locator.canvasId,
              blockRef: binding.blockRef
            },
            signal
          )
      };
      const authority = createWorkspaceAuthorityBindingResolver({
        local: {
          async inspect() {
            throw new Error("local_authority_unavailable");
          }
        },
        remote: {
          async inspect(candidate, blockRef, signal) {
            if (
              candidate.connectionProfileId !== locator.connectionProfileId ||
              candidate.workspaceId !== locator.workspaceId ||
              candidate.projectId !== locator.projectId ||
              candidate.canvasId !== locator.canvasId
            ) {
              throw new Error("workspace_execution_locator_mismatch");
            }
            const [availability, current] = await Promise.all([
              client.readRuntimeAvailability(candidate.canvasId, signal),
              client.getWorkAuthority(
                {
                  kind: "block",
                  workspaceId: locator.workspaceId,
                  projectId: locator.projectId,
                  canvasId: locator.canvasId,
                  blockRef
                },
                signal
              )
            ]);
            if (availability.schemaVersion !== "canvas-runtime-view/v2") {
              throw new Error("workspace_execution_content_authority_unavailable");
            }
            return {
              connectionProfileId: candidate.connectionProfileId,
              serverOrigin,
              workspaceId: candidate.workspaceId,
              projectId: candidate.projectId,
              canvasId: candidate.canvasId,
              blockRef,
              contentRevision: availability.authority.sourceRevision,
              graphFingerprint: availability.authority.graphFingerprint,
              authorityRevisions: current.revisions
            };
          }
        }
      });
      const coordinator = new WorkspaceExecutionCoordinator({
        authority,
        catalog: {
          list: ({ binding }, signal) => {
            const workspaceBinding = requireWorkspaceRemoteBinding(binding);
            return remote.listAgentEndpoints(
              {
                workspaceId: workspaceBinding.workspaceId,
                projectId: workspaceBinding.projectId,
                canvasId: workspaceBinding.canvasId
              },
              signal
            );
          }
        },
        workAuthority,
        local: {
          async launch() {
            throw new Error("local_execution_unavailable");
          }
        },
        remote: createRemoteWorkspaceExecutionAdapter({
          workAuthority,
          command: {
            dispatch: ({ intent }, signal) => remote.dispatchRemoteOperation(intent, signal)
          },
          query: {
            recover: ({ binding, idempotencyKey }, signal) =>
              remote.lookupRemoteOperation(
                { canvasId: binding.canvasId, blockRef: binding.blockRef, idempotencyKey },
                signal
              ),
            observe: ({ operationId }, signal) =>
              remote.observeRemoteOperation(operationId, signal),
            replay: ({ operationId, afterCursor }, signal) =>
              remote.replayRemoteOperationEvents(operationId, { afterCursor }, signal),
            interactions: ({ operationId, cursor }, signal) =>
              remote.listRemoteOperationInteractions(operationId, { cursor }, signal)
          },
          interaction: {
            respond: ({ operationId, response }, signal) =>
              remote.settleRemoteOperationInteraction(operationId, response, signal)
          },
          resume: {
            read: ({ operationId, actionId }, signal) =>
              remote.readRemoteResumeStatus(operationId, actionId, signal),
            execute: ({ command }, signal) =>
              remote.executeRemoteOperationAction(command.operationId, command, signal)
          }
        }),
        sessions: this.sessions,
        sessionStorage: (binding) =>
          namespaceFor({
            profileId:
              binding.kind === "remote" ? binding.connectionProfileId : locator.connectionProfileId,
            serverOrigin,
            workspaceId: locator.workspaceId,
            projectId: locator.projectId,
            canvasId: locator.canvasId
          }),
        sessionStorageForRequest: () =>
          namespaceFor({
            profileId: locator.connectionProfileId,
            serverOrigin,
            workspaceId: locator.workspaceId,
            projectId: locator.projectId,
            canvasId: locator.canvasId
          }),
        idempotencyKey: randomUUID
      });
      return operation({ coordinator, client, serverOrigin });
    });
  }
}
