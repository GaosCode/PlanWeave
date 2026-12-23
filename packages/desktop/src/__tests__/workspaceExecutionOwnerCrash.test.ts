import { unblockBlock } from "../../../runtime/src/taskManager/blockStatusMutations.js";
import { getGraphViewModel } from "../../../runtime/src/desktop/graphApi.js";
import { executionAttemptIdSchema } from "@planweave-ai/agent-host-protocol";
import { readState, writeState } from "../../../runtime/src/state.js";
import { resolveTaskCanvasWorkspace } from "@planweave-ai/runtime";
import { blockPendingOwnerLaunch } from "../renderer/hooks/useWorkspaceOwnerRecovery.js";
import { runOwnerRemoteExecutor } from "./helpers/ownerRemoteExecutor.js";
import { fork } from "node:child_process";
import { previewClaimNext } from "../../../runtime/src/desktop/claimPreviewApi.js";
import { once } from "node:events";
import { cp, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { completeDispatchToTerminal } from "../../../server/src/__tests__/support/remoteBlockCoordinatorFixture.js";
import { ownerSessionStorage } from "../main/workspaceExecutionOwnerCanvas.js";
import { WorkspaceExecutionStartIntents } from "../main/workspaceExecutionStartIntents.js";
import { DesktopWorkspaceExecutionSessionRepository } from "../main/workspaceExecutionDesktopSessionRepository.js";
import { releaseForOwner } from "./helpers/ownerRetryStart.js";
import { setupWorkspaceExecutionStartServer } from "./workspaceExecutionStartServerFixture.js";

it.each([
  "lost",
  "active",
  "preparing",
  "running",
  "failure",
  "failure-direct",
  "failure-healthy",
  "failure-follow",
  "failure-legacy",
  "stop",
  "stale",
  "reset",
  "reset-ack",
  "report",
  "identity",
  "concurrent",
  "lost-stop",
  "query"
])("recovers an owner retry after process exit at %s", async (scenario) => {
  const mode = scenario.startsWith("failure-") ? "failure" : scenario;
  const reset = mode === "reset" || mode === "reset-ack";
  const h = await setupWorkspaceExecutionStartServer(true);
  const home = join(h.root, "desktop");
  await cp(h.f.workspace.home, home, { recursive: true });
  function select(path: string) {
    process.env.PLANWEAVE_HOME = path;
    process.env.PLANWEAVE_DESKTOP_SETTINGS_FILE = join(path, "desktop-settings.json");
  }
  select(home);
  const owner = await releaseForOwner(h.input);
  const input = owner.request;
  const { locator } = input;
  const preview = (blockRef: string) =>
    previewClaimNext(
      h.input.locator.projectRoot,
      locator.canvasId,
      { kind: "block", blockRef },
      { parallel: false }
    );
  const original = await owner.disk();
  for (let index = 0; index < 2; index++)
    expect(await preview(input.blockRef)).toMatchObject({ kind: "block", ref: input.blockRef });
  expect(await owner.disk()).toBe(original);
  expect(h.launches()).toBe(0);
  const journal = new WorkspaceExecutionStartIntents(h.root);
  const sessions = async () =>
    (
      await new DesktopWorkspaceExecutionSessionRepository(h.root).list(
        ownerSessionStorage(h.input.locator)
      )
    ).sessions;
  let snapshot = "";
  async function startInChild(input: typeof owner.request) {
    const child = fork(
      new URL("./workspaceExecutionPreSessionCrashFixture.ts", import.meta.url),
      [JSON.stringify({ root: h.root, token: h.token, input, preparing: mode === "preparing" })],
      {
        execArgv: [
          "--import",
          "tsx",
          ...(mode === "preparing" ? ["--experimental-test-module-mocks"] : [])
        ],
        stdio: ["ignore", "ignore", "inherit", "ipc"]
      }
    );
    const exit = once(child, "exit");
    try {
      await new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("exit", () => reject(Error("unexpected exit")));
        child.on(
          "message",
          async (msg: {
            kind: string;
            url: string;
            id: number;
            body: string;
            method: string;
            error: string;
          }) => {
            try {
              if (msg.kind === "request") {
                select(h.f.workspace.home);
                const response = await h.request(msg.url, { method: msg.method, body: msg.body });
                select(home);
                if (msg.method === "POST") {
                  expect(msg.body).not.toContain(owner.retry.version);
                  if (mode === "lost" || mode === "lost-stop") {
                    resolve();
                    return;
                  }
                  if (mode === "stale" || reset) {
                    await owner.reset();
                    snapshot = await owner.disk();
                  }
                }
                child.send({
                  kind: "response",
                  id: msg.id,
                  status: response.status,
                  body: await response.text()
                });
              } else {
                if (mode === "stale" || reset) expect(msg.error).toContain("auto_run_retry_stale");
                else
                  expect(msg.kind, msg.error).toBe(
                    mode === "preparing" ? "preparing" : "unexpected-start-completion"
                  );
                resolve();
              }
            } catch (e) {
              reject(e);
            }
          }
        );
      });
      expect((await journal.read(input))?.cancellation).toBeNull();
      expect((await sessions())[0].workspaceExecution?.cancellationIntent).toBeUndefined();
      expect(await h.create().recoverCancellations({ locator })).toMatchObject({
        starts: [],
        sessions: []
      });
    } finally {
      if (child.exitCode === null) child.kill();
      await exit;
      select(home);
    }
  }
  await startInChild(input);
  const operation = h.f.operations.findByIdempotencyKeyInScope({
    ...h.f.locator,
    blockRef: input.blockRef,
    idempotencyKey: "workspace-execution-" + input.startRequestId
  });
  if (!operation) throw Error("operation_missing");
  if (!snapshot)
    expect((await owner.read()).remoteOwnership?.phase).toBe(
      mode === "lost" || mode === "lost-stop"
        ? undefined
        : mode === "preparing"
          ? "preparing"
          : "active"
    );
  select(h.f.workspace.home);
  const dispatch = h.f.dispatches.getRequired(operation.dispatchId);
  const reopen = () => h.create().recoverCancellations({ locator });
  const checkUnavailableProfile = async (
    settled: boolean,
    launches = 1,
    expectedIntent?: Awaited<ReturnType<typeof journal.read>>
  ) => {
    const before = await owner.disk();
    const priorSessions = await sessions();
    const intent = await journal.read(input);
    const service = h.create();
    const profile = vi
      .spyOn(service["operatorControl"], "withExecutionProfile")
      .mockRejectedValue(Error("remote_observation_unavailable"));
    try {
      const recovered = await service.recoverCancellations({ locator });
      const retries = recovered.pendingOwnerRetries ?? [];
      const setError = vi.fn();
      const graph = await getGraphViewModel(
        await resolveTaskCanvasWorkspace(locator.projectRoot, locator.canvasId)
      );
      const blocked = blockPendingOwnerLaunch({ retries }, { kind: "project" }, graph, {
        setError
      });
      expect({
        retries,
        blocked,
        calls: profile.mock.calls.length,
        errors: setError.mock.calls
      }).toEqual(
        settled
          ? { retries: [], blocked: false, calls: 0, errors: [] }
          : {
              retries: [{ blockRef: input.blockRef, error: "remote_observation_unavailable" }],
              blocked: true,
              calls: 1,
              errors: [[`owner_recovery_pending:remote_observation_unavailable:${input.blockRef}`]]
            }
      );
      expect(await owner.disk()).toBe(before);
      expect(await sessions()).toEqual(priorSessions);
      expect(await journal.read(input)).toEqual(expectedIntent ?? intent);
      expect(h.launches()).toBe(launches);
    } finally {
      profile.mockRestore();
    }
  };
  if (mode === "running") {
    select(home);
    await checkUnavailableProfile(false);
    expect(await reopen()).toMatchObject({
      pendingOwnerRetries: [{ blockRef: input.blockRef, error: null }]
    });
    select(h.f.workspace.home);
  }
  let execution: Awaited<ReturnType<typeof runOwnerRemoteExecutor>> | undefined;
  const useExecutor = ["lost", "preparing", "active"].includes(mode);
  if (["reset", "reset-ack", "failure", "stop", "lost-stop"].includes(mode))
    h.f.dispatches.accept(
      h.f.host.id,
      "accepted",
      dispatch.id,
      dispatch.leaseId,
      dispatch.executionAttemptId
    );
  else
    await completeDispatchToTerminal(
      h.f,
      { operation },
      useExecutor
        ? async () => {
            execution = await runOwnerRemoteExecutor(h, dispatch.id);
            return execution.report;
          }
        : undefined
    );
  if (useExecutor) expect(execution).toBeDefined();
  select(home);
  if (mode === "failure" || mode === "stop" || mode === "lost-stop") {
    select(h.f.workspace.home);
    await h.f.dispatches.fail(
      h.f.host.id,
      "failure",
      dispatch.id,
      dispatch.leaseId,
      dispatch.executionAttemptId,
      {
        code: mode !== "failure" ? "execution_cancelled" : "remote_execution_failed",
        message: "failure",
        retryable: false
      }
    );
    select(home);
    const beforeWriteback = await journal.read(input);
    if (!beforeWriteback) throw Error("missing start");
    if (scenario === "failure-follow") {
      await h.create().follow({ ...input, sessionId: (await sessions())[0].sessionId });
    } else await reopen();
    const failed = await owner.disk();
    if (scenario.startsWith("failure-")) {
      expect((await sessions())[0].phase).toBe("failed");
      expect((await owner.read()).remoteOperationReceipt).toMatchObject({
        operationId: operation.id,
        outcome: "failed"
      });
      expect(h.launches()).toBe(1);
      const committed = await journal.read(input);
      expect(committed?.ownerSettlement).toMatchObject({
        operationId: operation.id,
        phase: "failed"
      });
      const runs = join(owner.resultsDir, "T-001", "blocks", "B-001", "runs");
      const artifacts = async () => {
        const files = await readdir(runs, { recursive: true, withFileTypes: true });
        return Promise.all(
          files
            .filter((file) => file.isFile())
            .map(async (file) => [file.name, await readFile(join(file.parentPath, file.name))])
        );
      };
      const records = await artifacts();
      expect(records.length).toBeGreaterThan(0);
      if (scenario === "failure-legacy") {
        await journal.write(beforeWriteback);
        await checkUnavailableProfile(true, 1, committed);
      }
      const workspace = await resolveTaskCanvasWorkspace(locator.projectRoot, locator.canvasId);
      await unblockBlock({
        projectRoot: workspace,
        ref: input.blockRef,
        reason: "Resolve failure and switch back to local execution"
      });
      const ready = await owner.read();
      expect(ready.status).toBe("ready");
      expect(ready.remoteOperationReceipt).toBeUndefined();
      expect(ready.retryRelease).toBeUndefined();
      expect(ready.remoteOwnership).toBeUndefined();
      expect(await preview(input.blockRef)).toMatchObject({ kind: "block", ref: input.blockRef });
      const released = await owner.disk();
      if (scenario === "failure-healthy")
        expect((await reopen()).pendingOwnerRetries ?? []).toEqual([]);
      await checkUnavailableProfile(true);
      await checkUnavailableProfile(true);
      expect((await reopen()).pendingOwnerRetries ?? []).toEqual([]);
      expect(await owner.disk()).toBe(released);
      expect(await artifacts()).toEqual(records);
      expect(
        h.f.mailbox.listAfter(h.f.host.id, 0).filter((m) => m.command.type === "cancel_execution")
      ).toHaveLength(0);
      if (scenario === "failure-direct") {
        select(h.f.workspace.home);
        await unblockBlock({
          projectRoot: h.f.workspace.init.workspace,
          ref: input.blockRef,
          reason: "Retry remote execution"
        });
        select(home);
        const next = await releaseForOwner(h.input);
        expect(next.startRequestId).not.toBe(input.startRequestId);
        await startInChild(next.request);
        expect((await journal.read(next.request))?.ownerSettlement).toBeUndefined();
        await checkUnavailableProfile(false, 2);
        expect(await reopen()).toMatchObject({
          pendingOwnerRetries: [{ blockRef: input.blockRef, error: null }]
        });
        const successor = h.f.operations.findByIdempotencyKeyInScope({
          ...h.f.locator,
          blockRef: input.blockRef,
          idempotencyKey: `workspace-execution-${next.startRequestId}`
        });
        if (!successor) throw Error("missing successor");
        expect(successor.id).not.toBe(operation.id);
        select(h.f.workspace.home);
        await completeDispatchToTerminal(h.f, { operation: successor });
        select(home);
        expect((await reopen()).pendingOwnerRetries ?? []).toEqual([]);
        expect((await owner.read()).remoteOperationReceipt).toMatchObject({
          operationId: successor.id,
          outcome: "completed"
        });
        expect(await journal.read(input)).toEqual(committed);
        await checkUnavailableProfile(true, 2);
        expect(h.launches()).toBe(2);
      }
      return;
    }
    await reopen();
    expect(await owner.disk()).toBe(failed);
    if (mode === "lost-stop") {
      expect(await owner.read()).toMatchObject({
        status: "ready",
        retryRelease: { version: owner.retry.version }
      });
      expect((await owner.read()).remoteOperationReceipt).toBeUndefined();
      expect((await sessions())[0].phase).toBe("stopped");
      expect((await owner.read()).remoteOwnership).toBeUndefined();
      expect((await journal.read(input))?.ownerSettlement).toMatchObject({
        operationId: operation.id,
        phase: "stopped"
      });
      await checkUnavailableProfile(true);
      await checkUnavailableProfile(true);
      expect(
        h.f.mailbox.listAfter(h.f.host.id, 0).filter((m) => m.command.type === "cancel_execution")
      ).toHaveLength(0);
      return;
    }
    expect((await owner.read()).remoteOperationReceipt).toMatchObject({
      operationId: operation.id,
      outcome: "failed"
    });
    if (mode === "failure") {
      expect((await sessions())[0].phase).toBe("failed");
      expect((await reopen()).pendingOwnerRetries ?? []).toEqual([]);
      await checkUnavailableProfile(true);
      await journal.write(beforeWriteback);
      expect((await journal.read(input))?.ownerSettlement).toBeUndefined();
      const { stateFile } = await resolveTaskCanvasWorkspace(locator.projectRoot, locator.canvasId);
      const state = await readState(stateFile);
      const receipt = state.blocks[input.blockRef].remoteOperationReceipt;
      if (!receipt) throw Error("missing receipt");
      receipt.executionAttemptId = executionAttemptIdSchema.parse("attempt-other");
      await writeState(stateFile, state);
      await checkUnavailableProfile(false);
    }
    expect(h.launches()).toBe(1);
    return;
  }
  const report = vi.spyOn(h.client, "readOwnerRemoteOperationTerminalResult");
  if (mode === "identity") {
    const valid = await h.client.readOwnerRemoteOperationTerminalResult(
      operation.id,
      h.input.locator.humanPrincipalId
    );
    report.mockClear();
    report.mockResolvedValueOnce({
      ...valid,
      metadata: { ...valid.metadata, blockRef: "T-002#B-001" }
    });
    const before = await owner.disk();
    expect(await reopen()).toMatchObject({
      pendingOwnerRetries: [
        { blockRef: input.blockRef, error: "owner_canvas_terminal_result_identity_mismatch" }
      ]
    });
    expect(await owner.disk()).toBe(before);
  }
  if (mode === "concurrent") {
    const service = h.create();
    await Promise.all([
      service.recoverCancellations({ locator }),
      service.recoverCancellations({ locator })
    ]);
  }
  if (mode === "report") report.mockRejectedValueOnce(Error("report_unavailable"));
  if (mode === "query")
    vi.spyOn(h.client, "observeRemoteOperation").mockRejectedValueOnce(Error("offline"));
  if (mode === "report" || mode === "query")
    expect(await reopen()).toMatchObject({
      pendingOwnerRetries: [{ blockRef: input.blockRef, error: expect.any(String) }]
    });
  if (mode === "report") {
    expect((await sessions())[0].phase).toBe("completed");
    expect((await owner.read()).remoteOperationReceipt).toBeUndefined();
    await checkUnavailableProfile(false);
  }
  const execute = h.client.executeRemoteOperationAction.bind(h.client);
  const cancel = vi.spyOn(h.client, "executeRemoteOperationAction");
  if (mode === "reset-ack") {
    cancel.mockImplementationOnce(async (...args) => {
      await execute(...args);
      throw Error("first_confirmation_lost");
    });
    await expect(reopen()).rejects.toThrow("first_confirmation_lost");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect((await journal.read(input))?.cancellationConfirmed).toBe(false);
    expect(await owner.disk()).toBe(snapshot);
    expect(
      h.f.mailbox.listAfter(h.f.host.id, 0).filter((m) => m.command.type === "cancel_execution")
    ).toHaveLength(1);
  }
  await reopen();
  if (reset) {
    if (mode === "reset-ack") {
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(cancel.mock.calls[1]).toEqual(cancel.mock.calls[0]);
      expect(cancel.mock.calls[0][1].actionId).toBe(
        (await journal.read(input))?.cancellation?.actionId
      );
    }
    expect((await journal.read(input))?.cancellation?.actionId).toBeTruthy();
    select(h.f.workspace.home);
    await h.f.dispatches.fail(
      h.f.host.id,
      "cancelled",
      dispatch.id,
      dispatch.leaseId,
      dispatch.executionAttemptId,
      { code: "execution_cancelled", message: "Cancelled", retryable: false }
    );
    select(home);
    await reopen();
    expect((await journal.read(input))?.cancellationConfirmed).toBe(true);
  }
  if (snapshot) expect(await owner.disk()).toBe(snapshot);
  else {
    expect(await owner.read()).toMatchObject({
      status: "completed",
      remoteOperationReceipt: { operationId: operation.id, outcome: "completed" }
    });
    expect((await owner.read()).retryRelease).toBeUndefined();
    const runs = join(owner.resultsDir, "T-001", "blocks", "B-001", "runs");
    const entries = (await readdir(runs)).filter(
      (name) => name !== ".planweave-task-workspace-run-index"
    );
    const receipt = (await owner.read()).remoteOperationReceipt;
    if (receipt?.outcome !== "completed") throw Error("missing report");
    expect(entries).toEqual([receipt.runId]);
    expect(await readFile(join(runs, entries[0], "report.md"), "utf8")).toBe(
      execution?.report.toString() ?? "# Remote result\n\nCompleted by the remote host.\n"
    );
    expect(report).toHaveBeenCalledTimes(mode === "report" || mode === "identity" ? 2 : 1);
  }
  const completed = await owner.disk();
  await reopen();
  expect(await owner.disk()).toBe(completed);
  if (!snapshot) {
    expect(await preview(input.blockRef)).toMatchObject({ kind: "none" });
    expect(await preview("T-002#B-001")).toMatchObject({ kind: "block", ref: "T-002#B-001" });
  }
  expect((await sessions())[0].phase).toBe(reset ? "stopped" : "completed");
  if (mode === "stale") {
    expect(await owner.disk()).toBe(snapshot);
    expect((await journal.read(input))?.ownerSettlement).toMatchObject({
      operationId: operation.id,
      phase: "completed"
    });
    await checkUnavailableProfile(true);
    await checkUnavailableProfile(true);
    expect(report).not.toHaveBeenCalled();
  }
  if (mode === "active") {
    const receipt = (await owner.read()).remoteOperationReceipt;
    if (receipt?.outcome !== "completed") throw Error("missing report");
    const path = join(
      owner.resultsDir,
      "T-001",
      "blocks",
      "B-001",
      "runs",
      receipt.runId,
      "report.md"
    );
    const bytes = await readFile(path);
    expect((await reopen()).pendingOwnerRetries ?? []).toEqual([]);
    await checkUnavailableProfile(true);
    expect(await readFile(path)).toEqual(bytes);
    expect(report).toHaveBeenCalledOnce();
  }
  if (execution) {
    const events = await execution.events();
    expect(events.filter((e) => e.endsWith(" spawn"))).toHaveLength(1);
    expect(events.filter((e) => e.endsWith(" session/prompt"))).toHaveLength(1);
  }
  expect(h.launches()).toBe(1);
  expect(
    h.f.mailbox.listAfter(h.f.host.id, 0).filter((m) => m.command.type === "cancel_execution")
  ).toHaveLength(reset ? 1 : 0);
  if (mode === "reset-ack") {
    expect(h.f.operations.getRequired(operation.id).state).toBe("cancelled");
    select(h.f.workspace.home);
    await unblockBlock({
      projectRoot: h.f.workspace.init.workspace,
      ref: input.blockRef,
      reason: "new remote request"
    });
    select(home);
    expect(await owner.disk()).toBe(snapshot);
    const newInput = { ...h.input, startRequestId: "new-owner-after-cancel" };
    const next = await h.create().start(newInput);
    expect(h.launches()).toBe(2);
    if (next.handle.target !== "remote") throw Error("new remote execution missing");
    expect(next.handle.operationId).not.toBe(operation.id);
    expect((await owner.read()).remoteOwnership?.operationId).toBe(next.handle.operationId);
    expect((await owner.read()).remoteOwnership?.phase).toBe("active");
    const successor = h.f.operations.getRequired(next.handle.operationId);
    select(h.f.workspace.home);
    await completeDispatchToTerminal(h.f, { operation: successor }, async () => {
      const result = await runOwnerRemoteExecutor(h, successor.dispatchId);
      expect((await result.events()).filter((e) => e.endsWith(" session/prompt"))).toHaveLength(1);
      return result.report;
    });
    select(home);
    const terminal = await h.create().follow({ ...newInput, sessionId: next.session.sessionId });
    expect(terminal.session.phase).toBe("completed");
    await reopen();
    expect((await owner.read()).remoteOperationReceipt?.operationId).toBe(successor.id);
  }
}, 30000);
