import { readFile, rm, writeFile } from "node:fs/promises";
import { canvasScopeRefSchema } from "@planweave-ai/collaboration-protocol/core/primitives";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAuthorizedCanvasRuntimeStatusProjection,
  readAuthorizedCanvasRuntimeStatus
} from "../desktop/canvasRuntimeStatus.js";
import { loadDesktopGraphViewModelContext } from "../desktop/graph/readModel.js";
import { readState, writeState } from "../state.js";
import {
  claimBlock,
  claimNext,
  createRemoteBlockRuntimePort,
  remoteBlockActiveIdentitySchema,
  submitBlockResult,
  submitFeedback
} from "../taskManager/index.js";
import { createTestWorkspace, writeReport } from "./promptTestHelpers.js";
import {
  activeIdentity,
  addProjectBlocker,
  claimIdentity,
  remoteManifest,
  reviewReportInput
} from "./remoteBlockTestHelpers.js";

const scope = canvasScopeRefSchema.parse({ workspaceId: "w", projectId: "p", canvasId: "default" });

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe("authorized canvas runtime status", () => {
  it("returns current task/block statuses without device-private runtime fields", async () => {
    const fixture = await createTestWorkspace();
    directories.push(fixture.home, fixture.root);
    const state = await readState(fixture.init.workspace.stateFile);
    state.blocks["T-001#B-001"] = {
      status: "completed",
      lastRunId: "private-run-id"
    };
    state.blocks["T-001#R-001"] = {
      status: "completed",
      completionReason: "passed",
      lastRunId: "private-review-run-id"
    };
    await writeState(fixture.init.workspace.stateFile, state);

    const projection = await readAuthorizedCanvasRuntimeStatus({
      projectRoot: fixture.root,
      canvasId: "default",
      expectedPackageDir: fixture.init.workspace.packageDir,
      scope,
      capturedAt: "2026-08-01T00:00:00.000Z"
    });

    expect(projection.tasks).toContainEqual({
      taskId: "T-001",
      status: "implemented",
      openFeedbackCount: 0
    });
    expect(projection.blocks).toContainEqual({
      ref: "T-001#R-001",
      status: "completed",
      completionReason: "passed",
      stopped: false,
      blockedReason: null,
      divergenceReason: null,
      dispatchable: false
    });
    expect(JSON.stringify(projection)).not.toContain("private-run-id");
  });

  it("projects required reviews through remote dispatch readiness", async () => {
    const fixture = await createTestWorkspace();
    directories.push(fixture.home, fixture.root);
    const initialContext = await loadDesktopGraphViewModelContext(fixture.init.workspace);
    const initial = await buildAuthorizedCanvasRuntimeStatusProjection({
      context: initialContext,
      scope
    });
    expect(initial.blocks.find((block) => block.ref === "T-001#R-001")?.dispatchable).toBe(false);

    const state = await readState(fixture.init.workspace.stateFile);
    state.blocks["T-001#B-001"] = { status: "completed", lastRunId: "RUN-001" };
    await writeState(fixture.init.workspace.stateFile, state);
    const readyContext = await loadDesktopGraphViewModelContext(fixture.init.workspace);
    const ready = await buildAuthorizedCanvasRuntimeStatusProjection({
      context: readyContext,
      scope
    });

    expect(ready.blocks.find((block) => block.ref === "T-001#R-001")).toMatchObject({
      status: "ready",
      dispatchable: true
    });
  });

  it.each([
    [1, "in_progress"],
    [2, "open"],
    [2, "in_progress"]
  ] as const)("shares %i slots with real feedback and dispatches a peer at %s", async (limit, phase) => {
    const manifest = remoteManifest({ parallel: true, upstreamTask: true });
    manifest.edges = [];
    manifest.execution.parallel.maxConcurrent = limit;
    const {
      root: projectRoot,
      home,
      init: { workspace }
    } = await createTestWorkspace(manifest);
    directories.push(home, projectRoot);
    const ref = "T-001#R-001";
    const peer = "T-002#B-001";
    const port = createRemoteBlockRuntimePort({ projectRoot });
    await claimBlock({ projectRoot, ref: "T-001#B-001" });
    await submitBlockResult({
      projectRoot,
      ref: "T-001#B-001",
      reportPath: await writeReport(projectRoot, "done.md")
    });
    const owner = activeIdentity(await port.inspect({ ref }));
    const other = remoteBlockActiveIdentitySchema.required().parse({
      ...activeIdentity(await port.inspect({ ref: peer })),
      operationId: "peer",
      dispatchId: "peer-dispatch",
      executionAttemptId: "peer-attempt"
    });
    const project = async () => {
      const context = await loadDesktopGraphViewModelContext(workspace);
      const { blocks } = await buildAuthorizedCanvasRuntimeStatusProjection({ context, scope });
      return {
        state: context.state,
        review: blocks.find((b) => b.ref === ref),
        peer: blocks.find((b) => b.ref === peer)
      };
    };
    expect((await project()).review).toMatchObject({ status: "ready", dispatchable: true });
    await port.claim({ ref, ...claimIdentity(owner) });
    await port.activate({ ref, ...owner });
    await port.complete({ ref, ...owner, ...reviewReportInput("needs_changes") });
    const claimPeer = () => port.claim({ ref: peer, ...claimIdentity(other) });
    for (const status of ["open", "in_progress"]) {
      if (status === "in_progress") {
        expect(await claimNext({ projectRoot })).toMatchObject({
          kind: "feedback",
          sourceReviewBlockRef: ref,
          feedbackId: "FE-001"
        });
      }
      const before = await readFile(workspace.stateFile);
      const view = await project();
      expect(view.state.feedback["FE-001"]).toMatchObject({ status, sourceReviewBlockRef: ref });
      expect(view.state.blocks[ref]).toMatchObject({
        activeFeedbackId: "FE-001",
        latestReviewAttemptId: "REV-001"
      });
      expect(view.review).toMatchObject({ status: "in_progress", dispatchable: false });
      const started = status === "in_progress" && phase === "open";
      expect(view.peer).toMatchObject({
        status: started ? "in_progress" : "ready",
        dispatchable: limit === 2 && !started
      });
      if (limit === 1) {
        await expect(port.inspect({ ref: peer })).rejects.toMatchObject({
          code: "remote_block_not_dispatchable"
        });
        await expect(claimPeer()).rejects.toMatchObject({ code: "remote_block_not_dispatchable" });
      } else if (!started) {
        await expect(port.inspect({ ref: peer })).resolves.toMatchObject({ blockRef: peer });
      }
      expect(await readFile(workspace.stateFile)).toEqual(before);
      if (limit === 2 && phase === status) {
        await claimPeer();
        await port.activate({ ref: peer, ...other });
      }
    }
    await submitFeedback({
      projectRoot,
      reportPath: await writeReport(projectRoot, "response.md")
    });
    const resolved = await project();
    expect(resolved.state.feedback["FE-001"].status).toBe("resolved");
    expect(resolved.review).toMatchObject({ status: "in_progress", dispatchable: true });
    const resumed = remoteBlockActiveIdentitySchema.required().parse({
      ...activeIdentity(await port.inspect({ ref })),
      operationId: "resume",
      dispatchId: "resume-dispatch",
      executionAttemptId: "resume-attempt"
    });
    await port.claim({ ref, ...claimIdentity(resumed) });
    await port.activate({ ref, ...resumed });
    const active = await readState(workspace.stateFile);
    expect([...active.currentRefs].sort()).toEqual(limit === 1 ? [ref] : [ref, peer]);
    expect(active.currentReviewBlockRef).toBe(ref);
    await port.complete({ ref, ...resumed, ...reviewReportInput("passed") });
    const done = await project();
    expect(done.review).toMatchObject({
      status: "completed",
      completionReason: "passed",
      dispatchable: false
    });
    expect(done.state.currentReviewBlockRef).toBeNull();
    expect(done.state.currentRefs).toEqual(limit === 1 ? [] : [peer]);
    if (limit === 1) {
      expect(done.peer).toMatchObject({ status: "ready", dispatchable: true });
      await claimPeer();
      await port.activate({ ref: peer, ...other });
    }
    expect((await readState(workspace.stateFile)).blocks[peer].remoteOwnership).toMatchObject(
      other
    );
  });

  it("keeps project blockers and an unrelated free slot on the captured context", async () => {
    const manifest = remoteManifest({ parallel: true, upstreamTask: true });
    manifest.execution.parallel.maxConcurrent = 2;
    manifest.edges = [];
    const task = manifest.nodes[1];
    if (task.type !== "task") throw new Error("Expected a task fixture.");
    manifest.nodes.push({
      ...task,
      id: "T-003",
      prompt: "nodes/T-003/prompt.md",
      blocks: [{ ...task.blocks[0], prompt: "nodes/T-003/blocks/B-001.prompt.md" }]
    });
    const {
      root: projectRoot,
      home,
      init: { workspace }
    } = await createTestWorkspace(manifest);
    directories.push(home, projectRoot);
    await addProjectBlocker(workspace);
    const port = createRemoteBlockRuntimePort({ projectRoot });
    const ref = "T-002#B-001";
    const owner = activeIdentity(await port.inspect({ ref }));
    await port.claim({ ref, ...claimIdentity(owner) });
    await port.activate({ ref, ...owner });
    const before = await readFile(workspace.stateFile);
    const context = await loadDesktopGraphViewModelContext(workspace);
    const blocked = "T-001#B-001";
    const available = "T-003#B-001";
    expect(
      context.status.claimHints.find((item) => item.ref === blocked)?.blockedByProject
    ).toEqual(["upstream:T-001"]);
    const direct = await buildAuthorizedCanvasRuntimeStatusProjection({ context, scope });
    const managed = await readAuthorizedCanvasRuntimeStatus({
      projectRoot: workspace,
      canvasId: "default",
      expectedPackageDir: workspace.packageDir,
      scope
    });
    expect(managed.packageFingerprint).toBe(direct.packageFingerprint);
    for (const projection of [direct, managed]) {
      expect(projection.blocks.find((b) => b.ref === blocked)?.dispatchable).toBe(false);
      expect(projection.blocks.find((b) => b.ref === available)?.dispatchable).toBe(true);
      expect(projection.blocks.find((b) => b.ref === ref)?.dispatchable).toBe(false);
    }
    await expect(port.inspect({ ref: blocked })).rejects.toMatchObject({
      code: "remote_block_not_dispatchable"
    });
    await expect(port.inspect({ ref: available })).resolves.toMatchObject({ blockRef: available });
    expect(await claimNext({ projectRoot, dryRun: true })).toMatchObject({
      kind: "block",
      ref: available
    });
    expect(await readFile(workspace.stateFile)).toEqual(before);
  });

  it("rejects a package path outside the authorized canvas", async () => {
    const fixture = await createTestWorkspace();
    directories.push(fixture.home, fixture.root);

    await expect(
      readAuthorizedCanvasRuntimeStatus({
        projectRoot: fixture.root,
        canvasId: "default",
        expectedPackageDir: `${fixture.init.workspace.packageDir}-other`,
        scope
      })
    ).rejects.toThrow("runtime_package_location_mismatch");
  });

  it("reads an explicit managed workspace without resolving its source cwd", async () => {
    const fixture = await createTestWorkspace();
    directories.push(fixture.home, fixture.root);
    const explicitWorkspace = {
      ...fixture.init.workspace,
      rootPath: "/source-cwd-must-not-be-resolved",
      sourceRoot: "/source-cwd-must-not-be-resolved"
    };

    await expect(
      readAuthorizedCanvasRuntimeStatus({
        projectRoot: explicitWorkspace,
        canvasId: "default",
        expectedPackageDir: explicitWorkspace.packageDir,
        scope
      })
    ).resolves.toMatchObject({
      scope: { workspaceId: "w", projectId: "p", canvasId: "default" }
    });
  });

  it("keeps runtime status and package fingerprint on one captured graph snapshot", async () => {
    const fixture = await createTestWorkspace();
    directories.push(fixture.home, fixture.root);
    const context = await loadDesktopGraphViewModelContext(fixture.init.workspace);
    const before = await buildAuthorizedCanvasRuntimeStatusProjection({
      context,
      scope,
      capturedAt: "2026-08-01T00:00:00.000Z"
    });
    const laterManifest = structuredClone(context.manifest);
    laterManifest.project.title = "Later manifest version";
    await writeFile(
      fixture.init.workspace.manifestFile,
      `${JSON.stringify(laterManifest, null, 2)}\n`,
      "utf8"
    );

    const after = await buildAuthorizedCanvasRuntimeStatusProjection({
      context,
      scope,
      capturedAt: "2026-08-01T00:00:00.000Z"
    });

    expect(after.packageFingerprint).toBe(before.packageFingerprint);
    expect(after.tasks).toEqual(before.tasks);
    expect(after.blocks).toEqual(before.blocks);
  });
});
