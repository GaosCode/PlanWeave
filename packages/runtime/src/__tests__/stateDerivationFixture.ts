import { createEmptyState } from "../state.js";
import { basicManifest } from "./promptTestHelpers.js";

export type TaskOrder = "forward" | "reverse" | "shuffle";

export function completedPrefixChain(count: number, order: TaskOrder) {
  const manifest = basicManifest({ parallel: true, maxConcurrent: 2 });
  const template = manifest.nodes[0];
  const state = createEmptyState();
  const ids = Array.from({ length: count }, (_, i) => `T-${String(i + 1).padStart(3, "0")}`);
  manifest.nodes = ids.map((id, index) => {
    const node = structuredClone(template);
    node.id = id;
    node.prompt = `nodes/${id}/prompt.md`;
    for (const block of node.blocks) {
      block.prompt = `nodes/${id}/blocks/${block.id}.prompt.md`;
    }
    if (index > 0) {
      manifest.edges.push({ from: id, to: ids[index - 1], type: "depends_on" });
    }
    if (index < count - 1) {
      state.blocks[`${id}#B-001`] = { status: "completed", lastRunId: "RUN-001" };
      state.blocks[`${id}#R-001`] = {
        status: "completed",
        latestReviewAttemptId: "REV-001",
        completionReason: "passed"
      };
      state.feedback[`FE-${index + 1}`] = {
        status: "resolved",
        sourceReviewBlockRef: `${id}#R-001`,
        latestSubmissionId: "FS-001",
        content: "Resolved"
      };
    }
    return node;
  });
  if (order === "reverse") manifest.nodes.reverse();
  if (order === "shuffle") {
    let seed = 20261216;
    const nodes = manifest.nodes;
    for (let i = nodes.length - 1; i > 0; i -= 1) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [nodes[i], nodes[j]] = [nodes[j], nodes[i]];
    }
  }
  return { manifest, state, ids };
}
