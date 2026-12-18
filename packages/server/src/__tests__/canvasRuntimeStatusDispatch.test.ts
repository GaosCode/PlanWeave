import { join } from "node:path";
import type {
  CanvasRuntimeStatusProjection,
  CanvasRuntimeStatusSnapshot
} from "@planweave-ai/collaboration-protocol/canvas/status";
import { describe, expect, it, vi } from "vitest";
import { runWorkspaceRemoteScopeFromAvailability } from "../../../desktop/src/renderer/collaboration/workspaceRemoteScopeScheduler.js";
import {
  basicManifest,
  createTestWorkspace,
  writeReport,
  writeReviewResult
} from "../../../runtime/src/__tests__/promptTestHelpers.js";
import {
  activeIdentity,
  addProjectBlocker,
  claimIdentity,
  reviewReportInput
} from "../../../runtime/src/__tests__/remoteBlockTestHelpers.js";
import { resolveTaskCanvasWorkspace } from "../../../runtime/src/desktop/canvasApi.js";
import { readAuthorizedCanvasRuntimeStatus } from "../../../runtime/src/desktop/canvasRuntimeStatus.js";
import { getGraphViewModel } from "../../../runtime/src/desktop/graph/readModel.js";
import {
  claimBlock,
  claimNext,
  createRemoteBlockRuntimePort,
  submitBlockResult,
  submitFeedback,
  submitReviewResult
} from "../../../runtime/src/taskManager/index.js";
import { CanvasRuntimeStatusRepository } from "../canvas/runtimeStatusRepository.js";
import { applyMigrations } from "../migrations.js";
import { openServerDatabase } from "../sqlite.js";

const scope = { workspaceId: "w", projectId: "p", canvasId: "default" };
const first = "T-001#B-001";
const review = "T-001#R-001";
const peer = "T-002#B-001";
const free = "T-003#B-001";
const otherReview = "T-003#R-001";

function row(status: CanvasRuntimeStatusProjection, ref: string) {
  const found = status.blocks.find((block) => block.ref === ref);
  if (!found) throw new Error(`missing_block:${ref}`);
  return found;
}

async function prepare(maxConcurrent: number) {
  const manifest = basicManifest({ parallel: true, maxConcurrent, includeSecondTask: true });
  manifest.execution.defaultExecutor = "remoteFixture";
  manifest.executors = {
    remoteFixture: {
      adapter: "agent",
      agent: "test-agent",
      runner: { transport: "acp", profileId: "test-acp" }
    }
  };
  const template = manifest.nodes[1];
  manifest.nodes.push({
    ...template,
    id: "T-003",
    prompt: "nodes/T-003/prompt.md",
    blocks: template.blocks.map((block) => ({
      ...block,
      prompt: `nodes/T-003/blocks/${block.id}.prompt.md`
    }))
  });
  const { root, home, init } = await createTestWorkspace(manifest, {
    trustPackageExecutors: false
  });
  const runtime = createRemoteBlockRuntimePort({ projectRoot: root });
  const status = () =>
    readAuthorizedCanvasRuntimeStatus({
      projectRoot: root,
      canvasId: scope.canvasId,
      expectedPackageDir: init.workspace.packageDir,
      scope
    });
  const databasePath = join(home, "shared.sqlite");
  const open = async () => {
    const db = await openServerDatabase(databasePath, 5_000);
    applyMigrations(db);
    return db;
  };
  let database = await open();
  const repository = () => new CanvasRuntimeStatusRepository(database);
  const reload = async () => {
    database.close();
    database = await open();
    const snapshot = repository().read(scope);
    if (!snapshot) throw new Error("missing_persisted_projection");
    return snapshot;
  };
  const check = async (snapshot: CanvasRuntimeStatusSnapshot, ref: string, expected: boolean) => {
    const owner = await status();
    expect(row(snapshot.status, ref)).toMatchObject({ status: "ready", dispatchable: expected });
    expect(row(owner, ref).dispatchable).toBe(expected);
    const execute = vi.fn(async () => {
      throw new Error("dispatch_observed");
    });
    await expect(
      runWorkspaceRemoteScopeFromAvailability({
        graph: await getGraphViewModel(root),
        scope: { kind: "block", blockRef: ref },
        binding: scope,
        readAvailability: async () => ({
          schemaVersion: "canvas-runtime-view/v1",
          state: { kind: "initialized", ...snapshot },
          execution: {
            schemaVersion: "canvas-runtime-availability/v1",
            kind: "available",
            status: owner,
            graphFingerprint: owner.packageFingerprint,
            sourceRevision: "test-source"
          }
        }),
        execute
      })
    ).rejects.toThrow(
      expected ? "dispatch_observed" : "workspace_remote_scope_idle:no_dispatchable_blocks"
    );
    expect(execute.mock.calls).toEqual(expected ? [[ref, undefined]] : []);
  };
  const merge = async (ref: string) =>
    repository().mergeRemoteMutationFromExecution(await status(), ref, manifest);
  return {
    root,
    workspace: init.workspace,
    runtime,
    status,
    manifest,
    repository,
    merge,
    reload,
    check,
    close: () => database.close()
  };
}

describe("shared dispatch after an authoritative mutation", () => {
  it.each([
    1, 2
  ])("counts an active review exactly once in %i slots through feedback and release", async (limit) => {
    const test = await prepare(limit);
    const { root: projectRoot, runtime } = test;
    try {
      for (const ref of [first, free]) {
        await claimBlock({ projectRoot, ref });
        await submitBlockResult({
          projectRoot,
          ref,
          reportPath: await writeReport(projectRoot, `${ref}.md`)
        });
      }
      test.repository().replaceFromExecution(await test.status());
      const owner = activeIdentity(await runtime.inspect({ ref: review }));
      await runtime.claim({ ref: review, ...claimIdentity(owner) });
      await runtime.activate({ ref: review, ...owner });
      const active = await test.merge(review);
      await test.check(active, peer, limit === 2);
      await test.check(active, otherReview, false);
      await runtime.complete({ ref: review, ...owner, ...reviewReportInput("needs_changes") });
      for (const phase of ["open", "in_progress"]) {
        if (phase === "in_progress") {
          expect(await claimNext({ projectRoot })).toMatchObject({
            kind: "feedback",
            feedbackId: "FE-001"
          });
        }
        const saved = await test.merge(review);
        const reloaded = await test.reload();
        expect(reloaded).toEqual(saved);
        expect(saved.status.tasks[0].openFeedbackCount).toBe(1);
        expect(JSON.stringify(saved.status)).not.toMatch(/FE-001|REV-001|operation-001/);
        await test.check(reloaded, otherReview, false);
        await test.check(reloaded, peer, limit === 2);
      }
      await submitFeedback({
        projectRoot,
        reportPath: await writeReport(projectRoot, "response.md")
      });
      const resumed = {
        ...activeIdentity(await runtime.inspect({ ref: review })),
        operationId: "resume",
        dispatchId: "resume",
        executionAttemptId: "resume"
      };
      await runtime.claim({ ref: review, ...claimIdentity(resumed) });
      await runtime.activate({ ref: review, ...resumed });
      await runtime.complete({ ref: review, ...resumed, ...reviewReportInput("passed") });
      const completed = await test.merge(review);
      expect(completed.status.tasks[0]).toMatchObject({
        status: "implemented",
        openFeedbackCount: 0
      });
      const released = await test.reload();
      await test.check(released, peer, true);
      await test.check(released, otherReview, true);
    } finally {
      test.close();
    }
  });

  it.each([
    false,
    true
  ])("retains project restrictions and releases transient capacity, legacy: %s", async (legacy) => {
    const test = await prepare(2);
    const { workspace, runtime, manifest } = test;
    try {
      await addProjectBlocker(workspace);
      const initial = await test.status();
      expect(JSON.stringify(initial)).not.toContain("upstream");
      if (legacy) {
        for (const block of initial.blocks) {
          delete block.stopped;
          block.blockedReason = null;
        }
      }
      test.repository().replaceFromExecution(initial);
      const id = activeIdentity(await runtime.inspect({ ref: peer }));
      await runtime.claim({ ref: peer, ...claimIdentity(id) });
      await runtime.activate({ ref: peer, ...id });
      const incoming = await test.status();
      row(incoming, first).dispatchable = true;
      row(incoming, first).blockedReason = null;
      row(incoming, free).dispatchable = false;
      row(incoming, free).blockedReason = "Not from the owner";
      const active = test.repository().mergeRemoteMutationFromExecution(incoming, peer, manifest);
      await test.check(active, first, false);
      await test.check(active, free, true);
      expect(row(active.status, free).blockedReason).toBeNull();
      await runtime.fail({
        ref: peer,
        ...id,
        failure: { code: "execution_cancelled", message: "Fixture", retryable: false }
      });
      await test.merge(peer);
      const released = await test.reload();
      expect(row(released.status, peer).blockedReason).toBe(
        "[execution_cancelled] Remote execution was cancelled."
      );
      expect(row(released.status, peer)).toEqual(row(await test.status(), peer));
      await test.check(released, first, false);
      await test.check(released, free, true);
      await expect(runtime.inspect({ ref: first })).rejects.toMatchObject({
        code: "remote_block_not_dispatchable"
      });
      const projectRoot = await resolveTaskCanvasWorkspace(workspace, "upstream");
      await claimBlock({ projectRoot, ref: first });
      await submitBlockResult({
        projectRoot,
        ref: first,
        reportPath: await writeReport(test.root, "up.md")
      });
      await claimBlock({ projectRoot, ref: review });
      await submitReviewResult({
        projectRoot,
        ref: review,
        resultPath: await writeReviewResult(test.root, "passed", "Done")
      });
      await expect(runtime.inspect({ ref: first })).resolves.toMatchObject({ blockRef: first });
      const refreshed = test.repository().replaceFromExecution(await test.status());
      expect(refreshed.status.packageFingerprint).toBe(initial.packageFingerprint);
      await test.check(await test.reload(), first, true);
      await test.check(await test.merge(peer), first, true);
    } finally {
      test.close();
    }
  });

  it.each([
    "orphan",
    "multiple",
    "concurrent"
  ])("rejects ambiguous public review references: %s", async (kind) => {
    const test = await prepare(3);
    try {
      const status = await test.status();
      if (kind !== "orphan") {
        row(status, first).status = "completed";
        row(status, review).status = "in_progress";
      }
      if (kind === "concurrent") {
        row(status, free).status = "completed";
        row(status, otherReview).status = "in_progress";
      } else {
        status.tasks[0].openFeedbackCount = kind === "multiple" ? 2 : 1;
      }
      test.repository().replaceFromExecution(status);
      const incoming = structuredClone(status);
      incoming.tasks[0].openFeedbackCount = 0;
      row(incoming, review).status = "completed";
      const merged = test
        .repository()
        .mergeRemoteMutationFromExecution(incoming, peer, test.manifest);
      expect(merged.status.blocks.some((block) => block.dispatchable)).toBe(false);
      expect(merged.status.tasks[0].openFeedbackCount).toBe(status.tasks[0].openFeedbackCount);
      expect(await test.reload()).toEqual(merged);
    } finally {
      test.close();
    }
  });
});
