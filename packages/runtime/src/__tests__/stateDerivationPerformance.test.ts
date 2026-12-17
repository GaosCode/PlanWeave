import { describe, expect, it, vi } from "vitest";
import * as compiler from "../graph/compileTaskGraph.js";
import { manifestSchema } from "../schema/manifest.js";
import { runtimeStateSchema } from "../schema/runtimeState.js";
import { ensureStateForManifest } from "../state.js";
import type { PlanPackageManifest, RuntimeState } from "../types.js";
import { completedPrefixChain } from "./stateDerivationFixture.js";

function measureDerivation(manifest: PlanPackageManifest, input: RuntimeState) {
  const counts = {
    feedbackPasses: 0,
    feedbackSources: 0,
    feedbackStatuses: 0,
    taskOrder: 0,
    taskLookups: 0,
    taskDegrees: 0,
    taskEdges: 0,
    blockVisits: 0,
    blockEdges: 0
  };
  const envelopes = Object.fromEntries(
    Object.entries(input.feedback).map(([id, envelope]) => [
      id,
      {
        ...envelope,
        get sourceReviewBlockRef() {
          counts.feedbackSources += 1;
          return envelope.sourceReviewBlockRef;
        },
        get status() {
          counts.feedbackStatuses += 1;
          return envelope.status;
        }
      }
    ])
  );
  const feedback = new Proxy(envelopes, {
    ownKeys(record) {
      counts.feedbackPasses += 1;
      return Reflect.ownKeys(record);
    }
  });

  type Visit = "taskOrder" | "taskEdges" | "blockVisits" | "blockEdges";
  function tracked(list: string[], field: Visit) {
    return new Proxy(list, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key) && Number(key) < target.length) {
          counts[field] += 1;
        }
        if (key === "length" && field === "taskEdges") counts.taskDegrees += 1;
        return Reflect.get(target, key, receiver);
      }
    });
  }
  function observe(index: Map<string, string[]>, field: Visit) {
    for (const [key, list] of index) index.set(key, tracked(list, field));
  }
  const compile = compiler.compileTaskGraph;
  const spy = vi.spyOn(compiler, "compileTaskGraph").mockImplementation((source) => {
    const graph = compile(source);
    graph.taskNodesInManifestOrder = tracked(graph.taskNodesInManifestOrder, "taskOrder");
    graph.blockRefsInManifestOrder = tracked(graph.blockRefsInManifestOrder, "blockVisits");
    observe(graph.taskDependenciesByTask, "taskEdges");
    observe(graph.taskDependentsByTask, "taskEdges");
    observe(graph.blocksByTask, "blockVisits");
    observe(graph.blockDependenciesByRef, "blockEdges");
    observe(graph.blockDependentsByRef, "blockEdges");
    const getBlocks = graph.blocksByTask.get.bind(graph.blocksByTask);
    graph.blocksByTask.get = (id) => {
      counts.taskLookups += 1;
      return getBlocks(id);
    };
    return graph;
  });
  try {
    const state = ensureStateForManifest(manifest, { ...input, feedback });
    return { state, visits: { ...counts }, compilations: spy.mock.calls.length };
  } finally {
    spy.mockRestore();
  }
}

function expectLinearDerivation(manifest: PlanPackageManifest, input: RuntimeState) {
  const before = JSON.stringify({ manifest, input });
  const tasks = manifest.nodes.length;
  const edges = manifest.edges.length;
  const blocks = manifest.nodes.flatMap((node) => node.blocks);
  const blockEdges = blocks.reduce((sum, block) => sum + block.depends_on.length, 0);
  const envelopes = Object.keys(input.feedback).length;
  const { state, visits, compilations } = measureDerivation(manifest, input);

  expect(compilations).toBe(1);
  expect(visits.feedbackPasses).toBe(1);
  expect(visits.feedbackSources).toBeGreaterThanOrEqual(envelopes);
  expect(visits.feedbackStatuses).toBeGreaterThanOrEqual(envelopes);
  expect.soft(visits.feedbackSources, "feedback source reads").toBeLessThanOrEqual(2 * envelopes);
  expect.soft(visits.feedbackStatuses, "feedback status reads").toBeLessThanOrEqual(2 * envelopes);
  expect.soft(visits.taskOrder, "manifest task visits").toBeLessThanOrEqual(2 * tasks);
  expect.soft(visits.taskLookups, "task block list reads").toBeLessThanOrEqual(4 * tasks);
  expect
    .soft(visits.taskDegrees, "adjacency lengths")
    .toBeLessThanOrEqual(3 * tasks + blocks.length + edges);
  expect.soft(visits.taskEdges, "task edge visits").toBeLessThanOrEqual(2 * edges);
  expect.soft(visits.blockVisits, "block visits").toBeLessThanOrEqual(7 * blocks.length);
  expect.soft(visits.blockEdges, "block edge visits").toBeLessThanOrEqual(2 * blockEdges);
  expect(JSON.stringify({ manifest, input })).toBe(before);
  expect(runtimeStateSchema.parse(state)).toEqual(state);
  return state;
}

describe("state derivation traversal bounds", () => {
  describe.each([150, 300])("%i tasks", (size) => {
    it.each([
      "forward",
      "reverse",
      "shuffle"
    ] as const)("propagates a %s chain in linear work", (order) => {
      const { manifest, state: input, ids } = completedPrefixChain(size, order);
      const state = expectLinearDerivation(
        manifestSchema.parse(manifest),
        runtimeStateSchema.parse(input)
      );
      const last = ids[size - 1];
      expect(state.tasks).toEqual(
        Object.fromEntries(
          ids.map((id) => [
            id,
            { status: id === last ? "ready" : "implemented", openFeedbackCount: 0 }
          ])
        )
      );
      expect(state.blocks).toEqual({
        ...input.blocks,
        [`${last}#B-001`]: { status: "ready", lastRunId: null },
        [`${last}#R-001`]: { status: "planned", lastRunId: null }
      });
      expect(state.feedback).toEqual(input.feedback);
      expect(Object.keys(state.tasks)).toEqual(manifest.nodes.map((node) => node.id));
      expect(Object.keys(state.blocks)).toEqual(
        manifest.nodes.flatMap((node) => node.blocks.map((block) => `${node.id}#${block.id}`))
      );
      expect(JSON.stringify(ensureStateForManifest(manifest, state))).toBe(JSON.stringify(state));
    });

    it("does not rescan resolved feedback for each newly unlocked review", () => {
      const { manifest, state } = completedPrefixChain(size, "reverse");
      manifest.edges = [];
      for (const node of manifest.nodes) {
        node.blocks.reverse();
        state.blocks[`${node.id}#B-001`] = { status: "completed" };
        state.blocks[`${node.id}#R-001`] = { status: "planned" };
      }
      const derived = expectLinearDerivation(manifest, state);
      expect(manifest.nodes.map(({ id }) => derived.blocks[`${id}#R-001`].status)).toEqual(
        Array(size).fill("ready")
      );
    });

    it("visits a wide join's incoming edges independently of its block count", () => {
      const { manifest, state, ids } = completedPrefixChain(size, "reverse");
      const join = manifest.nodes[0];
      manifest.edges = ids.slice(0, -1).map((to) => ({ from: join.id, to, type: "depends_on" }));
      join.blocks = ids.map((id) => ({
        id: `B-${id}`,
        type: "implementation",
        title: id,
        prompt: `nodes/${join.id}/blocks/B-${id}.prompt.md`,
        depends_on: []
      }));
      const derived = expectLinearDerivation(manifest, state);
      expect(derived.tasks[join.id].status).toBe("ready");
      expect(join.blocks.map(({ id }) => derived.blocks[`${join.id}#${id}`].status)).toEqual(
        Array(size).fill("ready")
      );
    });
  });
});
