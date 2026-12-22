import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import {
  captureAutoRunRetry,
  markBlockBlocked,
  releaseRemoteAutoRunRetry,
  resolveTaskCanvasWorkspace
} from "@planweave-ai/runtime";
import { resetDesktopRuntimeState } from "../../../../runtime/src/desktop/runApi.js";
import { readState } from "../../../../runtime/src/state.js";
import { autoRunRoot } from "../../../../runtime/src/desktop/runStateStore.js";
import { writePersistedAutoRunState } from "../../../../runtime/src/desktop/runStateRepository.js";
import { DesktopWorkspaceExecutionSessionRepository } from "../../main/workspaceExecutionDesktopSessionRepository.js";
import type { WorkspaceExecutionDesktopService } from "../../main/workspaceExecutionDesktopService.js";
import type { OwnerCanvasExecutionInput } from "../../main/workspaceExecutionOwnerCanvas.js";
import type { OperatorControlClient } from "../../main/operatorControl/OperatorControlClient.js";
import { autoRunRetryOwner } from "../../renderer/autoRunEvents.js";
import {
  desktopWorkspaceExecutionStartInputSchema,
  remoteRetryStartId
} from "../../shared/workspaceExecution.js";
import { autoRunState } from "./autoRunControlHarness.js";
import { workspaceExecutionHandlerResult } from "../../main/workspaceExecutionIpcResult.js";

export async function releaseForOwner(input: OwnerCanvasExecutionInput) {
  const { projectRoot, canvasId } = input.locator;
  const workspace = await resolveTaskCanvasWorkspace(projectRoot, canvasId);
  const ref = input.blockRef;
  const reason = "Missing input";
  await markBlockBlocked({ projectRoot: workspace, ref, reason });
  const version = (await readState(workspace.stateFile)).blocks[ref].blockedRecordId;
  const runId = "DESKTOP-RUN-0001";
  const directory = autoRunRoot(workspace, runId);
  const scope = { kind: "block", blockRef: ref } as const;
  const state = autoRunState({
    projectRoot,
    canvasId,
    runId,
    scope,
    currentRef: ref,
    error: reason,
    phase: "blocked",
    stepCount: 1,
    retryBlockVersion: version,
    statePath: join(directory, "state.json"),
    eventLogPath: join(directory, "events.ndjson")
  });
  state.explanation.nextAction = {
    kind: "resolve_error",
    ref,
    message: reason,
    command: null,
    targetPath: null
  };
  await writePersistedAutoRunState(state);
  const proof = await captureAutoRunRetry(workspace, scope, ref, autoRunRetryOwner(state));
  await releaseRemoteAutoRunRetry(workspace, proof);
  const retry = {
    requestId: proof.requestId,
    runId,
    version: proof.version,
    runVersion: proof.runVersion
  };
  const startRequestId = remoteRetryStartId(proof.requestId);
  const request = desktopWorkspaceExecutionStartInputSchema.parse({
    ...input,
    retry,
    startRequestId
  });
  expect(
    desktopWorkspaceExecutionStartInputSchema.safeParse({ ...input, startRequestId }).success
  ).toBe(false);
  expect(
    desktopWorkspaceExecutionStartInputSchema.safeParse({
      ...input,
      retry,
      startRequestId: "other"
    }).success
  ).toBe(false);
  return {
    request,
    resultsDir: workspace.resultsDir,
    retry,
    startRequestId,
    read: async () => (await readState(workspace.stateFile)).blocks[ref],
    disk: () => readFile(workspace.stateFile, "utf8"),
    reset: () =>
      resetDesktopRuntimeState(projectRoot, canvasId, { force: true, reason: "External reset" }),
    reblock: () => markBlockBlocked({ projectRoot: workspace, ref, reason })
  };
}

export async function verifyOwnerRetryStart(input: {
  mode: string;
  requestInput: OwnerCanvasExecutionInput;
  client: OperatorControlClient;
  first: WorkspaceExecutionDesktopService;
  restart: () => WorkspaceExecutionDesktopService;
  actions: { sideEffects(): number };
}) {
  const { mode, client, first, requestInput } = input;
  const { request, retry, startRequestId, reset, reblock, disk, read } =
    await releaseForOwner(requestInput);
  expect(await read()).toMatchObject({ status: "ready", retryRelease: { version: retry.version } });
  const send = client.dispatchRemoteOperation.bind(client);
  const list = client.listAgentEndpoints.bind(client);
  let snapshot: string | undefined;
  const dispatch = vi
    .spyOn(client, "dispatchRemoteOperation")
    .mockImplementation(async (...args) => {
      const result = await send(...args);
      if (mode === "start retry after dispatch") {
        await reset();
        snapshot = await disk();
      }
      return result;
    });
  const catalog = vi.spyOn(client, "listAgentEndpoints").mockImplementation(async (...args) => {
    const result = await list(...args);
    if (mode === "start retry cancel after catalog") {
      await expect(
        first.cancelStart({
          input: request,
          startRequestId,
          actionId: "cancel-retry",
          reason: "Retry superseded"
        })
      ).resolves.toEqual({
        version: "planweave.workspace-start-cancellation/v1",
        confirmed: false
      });
    }
    if (mode === "start retry after catalog") {
      await reset();
      snapshot = await disk();
    }
    return result;
  });
  if (mode === "start retry reset") await reset();
  if (mode === "start retry reblock") await reblock();
  snapshot = await disk();
  if (mode === "start retry replay") {
    const started = await first.start(request);
    const active = await read();
    expect(active.remoteOwnership).toMatchObject({ phase: "active", operationId: "operation-1" });
    expect(active.retryRelease).toBeUndefined();
    expect(active.retryClaim).toMatch(/^[0-9a-f]{64}$/);
    const replayed = await input.restart().start(request);
    expect(replayed.session.sessionId).toBe(started.session.sessionId);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(await read()).toEqual(active);
    expect(JSON.stringify(dispatch.mock.calls[0])).not.toContain(retry.runVersion);
    expect(JSON.stringify(dispatch.mock.calls[0])).not.toContain(retry.version);
    return;
  }
  const sessions = DesktopWorkspaceExecutionSessionRepository.prototype;
  const create = sessions.create;
  const created =
    mode === "start retry after session"
      ? vi.spyOn(sessions, "create").mockImplementationOnce(async function (
          this: DesktopWorkspaceExecutionSessionRepository,
          storage,
          record
        ) {
          const session = await create.call(this, storage, record);
          await reset();
          snapshot = await disk();
          return session;
        })
      : undefined;
  try {
    await expect(workspaceExecutionHandlerResult(() => first.start(request))).resolves.toEqual({
      ok: false,
      error: {
        code:
          mode === "start retry cancel after catalog"
            ? "workspace_execution_cancel_unconfirmed"
            : "auto_run_retry_stale"
      }
    });
    if (created) expect(created).toHaveBeenCalledOnce();
  } finally {
    created?.mockRestore();
  }
  expect(await disk()).toBe(snapshot);
  expect(catalog).toHaveBeenCalledTimes(mode.includes("after") ? 1 : 0);
  expect(dispatch).toHaveBeenCalledTimes(mode === "start retry after dispatch" ? 1 : 0);
  const restarted = input.restart();
  await expect(
    restarted.cancelStart({
      input: request,
      startRequestId,
      actionId: "cancel-retry",
      reason: "Retry superseded"
    })
  ).resolves.toMatchObject({ confirmed: true });
  expect(input.actions.sideEffects()).toBe(mode === "start retry after dispatch" ? 1 : 0);
  expect(await disk()).toBe(snapshot);
}
