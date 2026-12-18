import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureAuthorizedCanvasContent } from "../../../runtime/src/desktop/authorizedCanvasContent.js";
import { readAuthorizedCanvasRuntimeStatus } from "../../../runtime/src/desktop/canvasRuntimeStatus.js";
import { buildResetCanvasRuntimeStatusProjection } from "../../../runtime/src/desktop/resetCanvasRuntimeStatus.js";
import { createRemoteBlockRuntimePort } from "../../../runtime/src/taskManager/remoteBlockRuntime.js";
import { resetRuntimeState } from "../../../runtime/src/runSessions/reset.js";
import { readState, writeState } from "../../../runtime/src/state.js";
import {
  basicManifest,
  createTestWorkspace
} from "../../../runtime/src/__tests__/promptTestHelpers.js";
import { addProjectBlocker } from "../../../runtime/src/__tests__/remoteBlockTestHelpers.js";
import {
  loadProjectGraphForWorkspace,
  writeProjectGraph
} from "../../../runtime/src/projectGraph/index.js";
import {
  canvasProjectBlockedReason,
  capturePackageSnapshot,
  readRuntimeResetReceipt
} from "@planweave-ai/runtime";
import { actor, canvasCommandServiceFixture } from "./support/canvasCommandServiceFixture.js";
import { WorkspaceIdentityRepository } from "../identity/workspaceRepository.js";
import { inWriteTransaction } from "../sqlite.js";
import { readStableCanvasRuntimeEvidence } from "../canvas/contentFingerprint.js";
import { CanvasRuntimeCommandCoordinator } from "../canvas/runtimeCommandCoordinator.js";
import { CanvasRuntimeResetReceiptRepository } from "../canvas/runtimeCommandReceipts.js";
import type { CanvasRuntimeResetCommand } from "../canvas/executionRuntimePort.js";
import { AuthoritativeExecutionRuntimeAdapter } from "../canvas/authoritativeExecutionRuntimeAdapter.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

describe("Server reset and Host execution projection parity", () => {
  it.each([
    { legacy: false, mismatch: "none" },
    { legacy: true, mismatch: "none" },
    { legacy: true, mismatch: "stopped" },
    { legacy: false, mismatch: "status" },
    { legacy: false, mismatch: "spoofed" },
    { legacy: false, mismatch: "mislabeled" },
    { legacy: false, mismatch: "workspace" },
    { legacy: false, mismatch: "source" },
    { legacy: false, mismatch: "operation" },
    { legacy: false, mismatch: "readiness" }
  ])("validates Host reset before claim: $legacy / $mismatch", async ({ legacy, mismatch }) => {
    const manifest = basicManifest();
    manifest.execution.defaultExecutor = "codex-acp";
    manifest.executors = {
      "codex-acp": { adapter: "agent", agent: "codex", runner: { transport: "acp" } }
    };
    const fixture = await createTestWorkspace(manifest);
    directories.push(fixture.home, fixture.root);
    const workspace = fixture.init.workspace;
    const scope = { workspaceId: "w", projectId: "p", canvasId: "default" };
    const readStatus = () =>
      readAuthorizedCanvasRuntimeStatus({
        projectRoot: workspace,
        canvasId: "default",
        expectedPackageDir: workspace.packageDir,
        scope
      });
    const content = await captureAuthorizedCanvasContent({ projectRoot: workspace });
    const initial = await readStatus();
    const baseline = buildResetCanvasRuntimeStatusProjection({
      content: content.content,
      scope,
      packageFingerprint: initial.packageFingerprint
    });
    if (legacy) baseline.blocks = baseline.blocks.map(({ stopped: _stopped, ...block }) => block);
    const runtime = createRemoteBlockRuntimePort({ projectRoot: workspace });
    const evidence = await runtime.inspect({ ref: "T-001#B-001" });
    const state = await readState(workspace.stateFile);
    state.blocks["T-001#B-001"] = { status: "blocked", blockedReason: "Stopped by the user" };
    await writeState(workspace.stateFile, state);
    const command = {
      operationId: "reset-before-run",
      expectedSourceRevision: evidence.sourceRevision,
      expectedGraphFingerprint: initial.packageFingerprint
    };
    const merge = vi.fn();
    const adapter = new AuthoritativeExecutionRuntimeAdapter({
      delegate: {
        acquire: async () => ({
          runtime,
          artifacts: { read: vi.fn() },
          readStatus,
          release: vi.fn(),
          reset: async () => {
            await resetRuntimeState({ projectRoot: workspace });
            const status = await readStatus();
            if (mismatch === "stopped") status.blocks[0].stopped = true;
            if (mismatch === "status") status.blocks[0].status = "blocked";
            if (mismatch === "spoofed" || mismatch === "mislabeled") {
              for (const block of status.blocks) block.blockedReason = canvasProjectBlockedReason;
              if (mismatch === "spoofed") status.blocks[0].dispatchable = false;
            }
            if (mismatch === "workspace") status.scope.workspaceId = "other";
            if (mismatch === "readiness") status.blocks[0].dispatchable = false;
            return {
              operationId: mismatch === "operation" ? "other" : command.operationId,
              sourceRevision: mismatch === "source" ? "stale" : command.expectedSourceRevision,
              graphFingerprint: initial.packageFingerprint,
              status
            };
          }
        })
      },
      readContentAuthority: () => ({ packageFingerprint: initial.packageFingerprint, manifest }),
      resetBaselines: {
        latestAcceptedBaseline: () => ({ command, runtimeRevision: 1, status: baseline })
      },
      runtimeStatuses: {
        read: () => ({ runtimeRevision: 1, status: baseline }),
        mergeRemoteMutationFromExecution: merge
      }
    });

    if (mismatch !== "none") {
      await expect(adapter.acquire(scope)).rejects.toThrow(
        "canvas_runtime_reset_baseline_result_mismatch"
      );
      expect(merge).not.toHaveBeenCalled();
      return;
    }
    const lease = await adapter.acquire(scope);
    await expect(
      lease.runtime.claim({
        ref: "T-001#B-001",
        operationId: "run-after-reset",
        controlPlane: "owner",
        sourceRevision: evidence.sourceRevision,
        graphFingerprint: initial.packageFingerprint
      })
    ).resolves.toMatchObject({ ref: "T-001#B-001" });
    expect(merge).toHaveBeenCalledOnce();
  });

  it.each([
    "blocked",
    "released"
  ])("checks live project restrictions after a reset receipt: %s", async (changed) => {
    const manifest = basicManifest();
    manifest.execution.defaultExecutor = "remoteFixture";
    manifest.executors = {
      remoteFixture: {
        adapter: "agent",
        agent: "test-agent",
        runner: { transport: "acp", profileId: "test-acp" }
      }
    };
    const test = await canvasCommandServiceFixture({ manifest });
    const workspace = test.workspace.init.workspace;
    const scope = { workspaceId: "w", projectId: "p", canvasId: "default" };
    const readStatus = () =>
      readAuthorizedCanvasRuntimeStatus({
        projectRoot: workspace,
        canvasId: scope.canvasId,
        expectedPackageDir: workspace.packageDir,
        scope
      });
    const runtime = createRemoteBlockRuntimePort({ projectRoot: workspace });
    const ref = "T-001#B-001";
    const evidence = await runtime.inspect({ ref });
    const binding = readStableCanvasRuntimeEvidence(test.contentVersions, scope);
    if (!binding) throw new Error("test_content_authority_missing");
    expect(evidence.graphFingerprint).toBe(binding.target.graphFingerprint);
    const command = {
      operationId: "project-reset",
      expectedSourceRevision: binding.sourceRevision,
      expectedGraphFingerprint: binding.target.graphFingerprint
    };
    if (changed === "released") await addProjectBlocker(workspace);
    test.runtimeStatuses.replaceFromExecution(await readStatus());
    const receipts = new CanvasRuntimeResetReceiptRepository(test.database);
    const reset = vi.fn(async (input: CanvasRuntimeResetCommand) => {
      const { snapshot } = await capturePackageSnapshot({ projectRoot: workspace });
      expect(input.expectedSourceRevision).toBe(snapshot.sourceRevision);
      expect(input.expectedGraphFingerprint).toBe(evidence.graphFingerprint);
      const receipt = {
        operationId: input.operationId,
        sourceRevision: snapshot.sourceRevision,
        graphFingerprint: evidence.graphFingerprint
      };
      await resetRuntimeState({
        projectRoot: workspace,
        receipt: { ...receipt, committedAt: new Date().toISOString() }
      });
      expect(await readRuntimeResetReceipt({ projectRoot: workspace })).toMatchObject(receipt);
      return { ...receipt, status: await readStatus() };
    });
    const release = vi.fn();
    const acquire = () => ({ runtime, artifacts: { read: vi.fn() }, readStatus, release, reset });
    const coordinator = new CanvasRuntimeCommandCoordinator({
      access: test.access,
      workspaceIdentity: new WorkspaceIdentityRepository(test.database),
      contentVersions: test.contentVersions,
      runtimeStatuses: test.runtimeStatuses,
      receipts,
      executionLeases: { acquire, acquireAuthorityWinner: acquire },
      hasConflictingLease: () => false,
      commitTransaction: (action) => inWriteTransaction(test.database, action)
    });
    const request = {
      projectId: scope.projectId,
      canvasId: scope.canvasId,
      body: { ...command, expectedContentRevision: binding.target.revision }
    };
    const outcome = await coordinator.reset(actor("owner"), request);
    if (outcome.type !== "canvas.runtime.reset.accepted") {
      throw new Error(`expected_reset:${outcome.code}`);
    }
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    await expect(reset.mock.results[0].value).resolves.toMatchObject({
      operationId: command.operationId,
      sourceRevision: command.expectedSourceRevision,
      graphFingerprint: command.expectedGraphFingerprint
    });
    expect(outcome.status.blocks[0].dispatchable).toBe(changed === "blocked");
    expect(receipts.latestAcceptedBaseline(scope)?.status).toEqual(outcome.status);
    if (changed === "blocked") {
      await addProjectBlocker(workspace);
    } else {
      const project = await loadProjectGraphForWorkspace(workspace);
      await writeProjectGraph(workspace, { ...project.manifest, crossTaskEdges: [] });
    }
    const adapter = new AuthoritativeExecutionRuntimeAdapter({
      delegate: { acquire, acquireForHost: acquire },
      readContentAuthority: () => ({ packageFingerprint: evidence.graphFingerprint, manifest }),
      resetBaselines: receipts,
      runtimeStatuses: test.runtimeStatuses
    });
    const lease = await adapter.acquire(scope);
    try {
      expect(reset).toHaveBeenNthCalledWith(2, command);
      const inspect = lease.runtime.inspect({ ref });
      if (changed === "blocked") {
        await expect(inspect).rejects.toMatchObject({ code: "remote_block_not_dispatchable" });
      } else {
        await expect(inspect).resolves.toMatchObject({ blockRef: ref });
      }
      expect(await coordinator.reset(actor("owner"), request)).toEqual(outcome);
      expect(test.runtimeStatuses.read(scope)).toEqual({
        runtimeRevision: outcome.runtimeRevision,
        status: outcome.status
      });
    } finally {
      await lease.release();
    }
    expect(release).toHaveBeenCalledTimes(2);
  });
});
