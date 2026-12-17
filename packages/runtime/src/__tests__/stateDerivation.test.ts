import { describe, expect, it } from "vitest";
import { compileTaskGraph } from "../graph/compileTaskGraph.js";
import { createEmptyState, ensureStateForManifest } from "../state.js";
import { buildClaimReadiness } from "../taskManager/claimReadiness.js";
import { basicManifest } from "./promptTestHelpers.js";

describe("dependency-driven state derivation", () => {
  it.each([
    { root: true, reversed: false, active: true, expected: "ready" },
    { root: true, reversed: true, active: true, expected: "planned" },
    { root: false, reversed: false, active: true, expected: "planned" },
    { root: false, reversed: true, active: true, expected: "planned" },
    { root: true, reversed: true, active: false, expected: "ready" },
    { root: false, reversed: true, active: false, expected: "ready" }
  ])("derives a $expected review for root=$root, reversed=$reversed, active=$active", ({
    root,
    reversed,
    active,
    expected
  }) => {
    const manifest = basicManifest({
      includeSecondTask: true,
      taskDependsOn: root ? [] : ["T-002"]
    });
    if (reversed) manifest.nodes[0].blocks.reverse();
    const input = createEmptyState();
    input.blocks["T-002#B-001"] = { status: "completed" };
    input.blocks["T-002#R-001"] = { status: "completed", completionReason: "passed" };
    input.blocks["T-001#B-001"] = { status: "completed" };
    input.blocks["T-001#R-001"] = { status: "ready", latestReviewAttemptId: "REV-001" };
    const source = {
      sourceReviewBlockRef: "T-001#R-001",
      latestSubmissionId: null,
      content: "fix"
    };
    input.feedback.resolved = { ...source, status: "resolved" };
    input.feedback.dismissed = { ...source, status: "dismissed" };
    if (active) {
      input.feedback.first = { ...source, status: "open" };
      input.feedback.second = { ...source, status: "in_progress" };
      input.currentFeedbackId = "second";
    }
    const before = structuredClone({ manifest, input });

    const state = ensureStateForManifest(manifest, input);

    expect(state.tasks["T-001"]).toEqual({
      status: "in_progress",
      openFeedbackCount: active ? 2 : 0
    });
    expect(state.blocks["T-001#R-001"]).toEqual({
      status: expected,
      latestReviewAttemptId: "REV-001"
    });
    expect(state.feedback).toEqual(input.feedback);
    expect(state.currentFeedbackId).toBe(input.currentFeedbackId);
    expect(Object.keys(state.tasks)).toEqual(["T-001", "T-002"]);
    const graph = compileTaskGraph(manifest);
    expect(Object.keys(state.blocks)).toEqual(graph.blockRefsInManifestOrder);
    const readiness = buildClaimReadiness({ manifest, state, graph });
    expect(readiness.nextClaimable).toEqual(active ? [] : ["T-001#R-001"]);
    expect(JSON.stringify(ensureStateForManifest(manifest, state))).toBe(JSON.stringify(state));
    expect({ manifest, input }).toEqual(before);
  });

  it("retains counts and explicit block states when an upstream task is unfinished", () => {
    const manifest = basicManifest({ includeSecondTask: true, taskDependsOn: ["T-002"] });
    const input = createEmptyState();
    input.blocks["T-001#B-001"] = { status: "ready", lastRunId: "RUN-001" };
    input.blocks["T-001#R-001"] = { status: "in_progress", activeFeedbackId: "FE-001" };
    input.feedback["FE-001"] = {
      status: "open",
      sourceReviewBlockRef: "T-001#R-001",
      latestSubmissionId: null,
      content: "fix"
    };

    const state = ensureStateForManifest(manifest, input);

    expect(state.tasks["T-001"]).toEqual({ status: "planned", openFeedbackCount: 1 });
    expect(state.blocks["T-001#B-001"]).toEqual({ status: "planned", lastRunId: "RUN-001" });
    expect(state.blocks["T-001#R-001"]).toEqual(input.blocks["T-001#R-001"]);
    expect(state.tasks["T-002"]).toEqual({ status: "ready", openFeedbackCount: 0 });
  });

  it("keeps cyclic tasks planned even when their explicit blocks are complete", () => {
    const manifest = basicManifest({ includeSecondTask: true, taskDependsOn: ["T-002"] });
    manifest.edges.push({ type: "depends_on", from: "T-002", to: "T-001" });
    const input = createEmptyState();
    input.blocks["T-001#B-001"] = { status: "completed" };
    input.blocks["T-001#R-001"] = { status: "completed", completionReason: "passed" };

    const state = ensureStateForManifest(manifest, input);

    expect(compileTaskGraph(manifest).diagnostics.errors.map((issue) => issue.code)).toEqual([
      "depends_on_cycle"
    ]);
    expect(state.tasks).toEqual({
      "T-001": { status: "planned", openFeedbackCount: 0 },
      "T-002": { status: "planned", openFeedbackCount: 0 }
    });
    expect(state.blocks["T-001#B-001"].status).toBe("completed");
    expect(state.blocks["T-002#B-001"].status).toBe("planned");
  });

  it("keeps block cycles planned and leaves cycle diagnostics to the compiler", () => {
    const manifest = basicManifest();
    manifest.nodes[0].blocks[0].depends_on = ["R-001"];

    const state = ensureStateForManifest(manifest, createEmptyState());

    expect(compileTaskGraph(manifest).diagnostics.errors.map((issue) => issue.code)).toEqual([
      "block_depends_on_cycle"
    ]);
    expect(state.tasks["T-001"].status).toBe("ready");
    expect(state.blocks["T-001#B-001"].status).toBe("planned");
    expect(state.blocks["T-001#R-001"].status).toBe("planned");
  });

  it("uses only indexed dependencies when missing targets are diagnosed", () => {
    const manifest = basicManifest({ taskDependsOn: ["T-404"] });
    manifest.nodes[0].blocks[0].depends_on = ["B-404"];

    const state = ensureStateForManifest(manifest, createEmptyState());

    expect(compileTaskGraph(manifest).diagnostics.errors.map((issue) => issue.code)).toEqual([
      "block_dependency_missing",
      "edge_to_missing"
    ]);
    expect(state.tasks["T-001"].status).toBe("ready");
    expect(state.blocks["T-001#B-001"].status).toBe("ready");
  });
});
