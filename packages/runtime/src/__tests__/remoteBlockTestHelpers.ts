import { createHash } from "node:crypto";
import { join } from "node:path";
import type { z } from "zod";
import {
  createRemoteBlockRuntimePort,
  remoteBlockActiveIdentitySchema,
  type RemoteBlockCompletionInput
} from "../taskManager/index.js";
import { writeJsonFile } from "../json.js";
import { canonicalProjectCanvasNode, writeProjectGraph } from "../projectGraph/index.js";
import type { PlanPackageManifest, ProjectWorkspace } from "../types.js";
import { basicManifest, createTestWorkspace, writePromptFiles } from "./promptTestHelpers.js";

export function remoteManifest(
  options: { dependency?: boolean; parallel?: boolean; upstreamTask?: boolean } = {}
): PlanPackageManifest {
  const manifest = basicManifest({
    parallel: options.parallel,
    maxConcurrent: 1,
    includeSecondTask: options.upstreamTask
  });
  manifest.execution.defaultExecutor = "codex-acp";
  manifest.executors = {
    "codex-acp": {
      adapter: "agent",
      agent: "codex",
      runner: { transport: "acp" }
    }
  };
  if (options.dependency) {
    const task = manifest.nodes[0];
    if (task.type !== "task") {
      throw new Error("Expected the test manifest to start with a task.");
    }
    task.blocks.splice(1, 0, {
      id: "B-002",
      type: "implementation",
      title: "Consume first implementation",
      prompt: "nodes/T-001/blocks/B-002.prompt.md",
      depends_on: ["B-001"]
    });
    const review = task.blocks.find((block) => block.id === "R-001");
    if (review) {
      review.depends_on = ["B-002"];
    }
  }
  if (options.upstreamTask) {
    manifest.edges = [{ from: "T-002", to: "T-001", type: "depends_on" }];
  }
  return manifest;
}

const identitySchema = remoteBlockActiveIdentitySchema.required();

export function activeIdentity(candidate: { sourceRevision: string; graphFingerprint: string }) {
  return identitySchema.parse({
    operationId: "operation-001",
    controlPlane: "collaboration",
    sourceRevision: candidate.sourceRevision,
    graphFingerprint: candidate.graphFingerprint,
    dispatchId: "dispatch-001",
    executionAttemptId: "attempt-001"
  });
}

export function reportInput(bytes: RemoteBlockCompletionInput["reportBytes"]) {
  return {
    reportArtifactRef: `artifact:sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    reportBytes: bytes,
    transcript: {
      sessionId: "remote-session-001",
      executor: "codex-acp",
      agentId: "codex" as const,
      events: []
    }
  };
}

export async function addProjectBlocker(workspace: ProjectWorkspace) {
  const manifest = basicManifest();
  const upstream = join(workspace.workspaceRoot, "canvases", "upstream", "package");
  await writeJsonFile(join(upstream, "manifest.json"), manifest);
  await writePromptFiles(upstream, manifest);
  await writeProjectGraph(workspace, {
    version: "plan-project/v1",
    canvases: ["default", "upstream"].map((id) => canonicalProjectCanvasNode({ id, title: id })),
    edges: [],
    crossTaskEdges: [
      {
        from: { canvasId: "default", taskId: "T-001" },
        to: { canvasId: "upstream", taskId: "T-001" },
        type: "depends_on"
      }
    ]
  });
}

export function reviewReportInput(verdict: "passed" | "needs_changes", content = "Checked") {
  return reportInput(
    Buffer.from(
      JSON.stringify({
        reviewBlockRef: "T-001#R-001",
        taskId: "T-001",
        verdict,
        content
      })
    )
  );
}

export function claimIdentity(identity: z.input<typeof identitySchema>) {
  const { dispatchId: _dispatchId, executionAttemptId: _attemptId, ...claim } = identity;
  return claim;
}

export async function activateReadyBlock(manifest = remoteManifest()) {
  const workspace = await createTestWorkspace(manifest);
  const port = createRemoteBlockRuntimePort({ projectRoot: workspace.root });
  const candidate = await port.inspect({ ref: "T-001#B-001" });
  const identity = activeIdentity(candidate);
  await port.claim({ ref: "T-001#B-001", ...claimIdentity(identity) });
  await port.activate({ ref: "T-001#B-001", ...identity });
  return { ...workspace, port, candidate, identity };
}
