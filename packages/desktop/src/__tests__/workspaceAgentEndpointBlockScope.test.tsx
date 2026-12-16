import { act } from "@testing-library/react";
import type { DesktopAutoRunScope } from "@planweave-ai/runtime";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import {
  agentEndpointPreferenceKey,
  remoteAgentEndpointPreferenceKey
} from "../renderer/collaboration/agentEndpointPreferences";
import { createAgentEndpointRunPlan } from "../renderer/collaboration/agentEndpointRunPlan";
import type { AvailableAgentEndpoint } from "../renderer/collaboration/agentEndpointViewModel";
import { formatAgentEndpointRunError } from "../renderer/collaboration/formatAgentEndpointRunError";
import { createTranslator } from "../renderer/i18n";
import {
  graph,
  operation,
  project,
  remoteEndpoint,
  renderRun,
  taskPreferenceKey
} from "./workspaceAgentEndpointRunTestFixture";

type PlanInput = Parameters<typeof createAgentEndpointRunPlan>[0];
const [task] = graph.tasks;
const [target] = task.blocks;
const sibling = { ...target, blockId: "B-002", ref: "T-001#B-002" };
const review = {
  ...sibling,
  type: "review" as const,
  blockId: "R-001",
  ref: "T-001#R-001",
  status: "planned" as const,
  dispatchable: false
};
const sameId = { ...target, ref: "T-002#B-001" };
const scope = { kind: "block", blockRef: target.ref } as const;
const canvasId = "canvas-main";
const remoteCanvas = { workspaceId: "workspace-1", projectId: "project-server", canvasId };
const blockKey = (blockRef: string) =>
  agentEndpointPreferenceKey({
    projectRoot: project.rootPath,
    canvasId,
    scope: { kind: "block", blockRef }
  });
const local = { kind: "local", executorName: "codex" } as const;
const remote = { kind: "remote", remoteEndpointId: "endpoint-windows" } as const;
const secondary = { kind: "remote", remoteEndpointId: "secondary" } as const;
const missing = { kind: "remote", remoteEndpointId: "gone" } as const;
const localEndpoint: AvailableAgentEndpoint = {
  id: "local:codex",
  source: "local",
  executorName: "codex",
  displayName: "Codex",
  locationName: "",
  available: true,
  unavailableReason: null,
  capabilities: ["acp.codex"],
  localExecutorName: "codex"
};
const online = {
  ...remoteEndpoint,
  id: "remote:secondary",
  remoteEndpointId: "secondary",
  displayName: "Peer"
};
const offline = { ...online, available: false, unavailableReason: "host_offline" };
const endpoints = [localEndpoint, remoteEndpoint];
const base = { graph, project, canvasId, endpoints, scope };

function checkPlan(input: PlanInput) {
  const original = structuredClone(input);
  const result = createAgentEndpointRunPlan(input);
  expect(input).toStrictEqual(original);
  return result;
}

const peerCases = [
  { state: "online", endpoint: online, reason: null },
  {
    state: "offline",
    endpoint: offline,
    reason: "agent_endpoint_unavailable:T-001#B-002:Peer:host_offline"
  },
  {
    state: "missing",
    endpoint: null,
    reason: "agent_endpoint_unknown:T-001#B-002:remote:secondary:agent_endpoint_unknown"
  },
  {
    state: "mismatched",
    endpoint: { ...online, executorName: "grok", agentId: "grok" },
    reason: "agent_endpoint_preference_mismatch:T-001#B-002:grok->codex"
  },
  {
    state: "incompatible",
    endpoint: { ...online, capabilities: [] },
    reason: "agent_endpoint_unavailable:T-001#B-002:Peer:agent_endpoint_incompatible"
  }
];
const matrix = [local, remote].flatMap((preference) =>
  (["ready", "completed"] as const).flatMap((status) =>
    [true, false].flatMap((peerFirst) =>
      peerCases.map((peer) => ({ preference, status, peerFirst, ...peer }))
    )
  )
);

describe("single Block Agent Endpoint selection", () => {
  it.each(matrix)("$preference.kind target with $status $state peer, peer first=$peerFirst", ({
    preference,
    status,
    peerFirst,
    endpoint,
    reason
  }) => {
    const peer = { ...sibling, status, dispatchable: status === "ready" };
    const blocks = peerFirst ? [review, peer, target] : [target, peer, review];
    const input = {
      ...base,
      graph: {
        ...graph,
        tasks: [
          { ...task, taskId: "T-002", blocks: [sameId] },
          { ...task, blocks }
        ]
      },
      endpoints: endpoint ? [...endpoints, endpoint] : endpoints,
      preferences: {
        [taskPreferenceKey]: preference.kind === "local" ? remote : local,
        [blockKey(target.ref)]: preference,
        [blockKey(sibling.ref)]: secondary,
        [blockKey(review.ref)]: missing,
        [blockKey(sameId.ref)]: missing
      }
    };
    const plan = checkPlan(input);
    if (preference.kind === "local") {
      expect(plan).toEqual({ kind: "local_scope", scope });
    } else {
      expect(plan).toEqual({
        kind: "coordinated_block",
        selection: { task: input.graph.tasks[1], block: target, endpoint: remoteEndpoint }
      });
    }
    const peerPlan = checkPlan({ ...input, scope: { kind: "block", blockRef: peer.ref } });
    if (reason) expect(peerPlan).toEqual({ kind: "rejected", reason });
    else
      expect(peerPlan).toMatchObject({
        kind: "coordinated_block",
        selection: { block: peer, endpoint: online }
      });
  });
});

function renderScope(input: PlanInput, terminal = operation("completed")) {
  const cancelStart = vi.fn();
  const recover = vi.fn(async () => ({
    version: "planweave.workspace-cancellation-recovery/v1",
    starts: [],
    sessions: []
  }));
  const h = renderRun({
    graph: input.graph,
    endpoints: [...input.endpoints],
    preferences: input.preferences,
    remoteCanvasOnly: input.project === null,
    useCollaborationBridge: true,
    remoteTerminal: terminal,
    cancelWorkspaceExecutionStart: cancelStart,
    recoverWorkspaceExecutionCancellations: recover
  });
  return { ...h, cancelStart, recover };
}

type Hook = ReturnType<typeof renderScope>;

function expectNoExtraCommands(h: Hook) {
  expect(h.recover).toHaveBeenCalledOnce();
  expect(h.initializeWorkspaceCanvasRuntime).not.toHaveBeenCalled();
  expect(h.ensureWorkAuthority).not.toHaveBeenCalled();
  expect(h.stopLocal).not.toHaveBeenCalled();
  expect(h.cancelStart).not.toHaveBeenCalled();
  expect(h.cancelWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.executeAction).not.toHaveBeenCalled();
  expect(h.lifecycle.onCancelled).not.toHaveBeenCalled();
}

async function checkStart(input: PlanInput, expected: "remote" | "local" | "none", error?: string) {
  const h = renderScope(input);
  try {
    await act(() => h.result.current(input.scope));
    expectNoExtraCommands(h);
    expect(h.setError.mock.calls).toEqual(error ? [[error]] : []);
    expect(h.startLocal.mock.calls).toEqual(expected === "local" ? [[input.scope]] : []);
    const count = expected === "remote" ? 1 : 0;
    for (const call of [
      h.startWorkspaceExecution,
      h.dispatch,
      h.followWorkspaceExecution,
      h.lifecycle.onStarted,
      h.lifecycle.onCompleted
    ]) {
      expect(call).toHaveBeenCalledTimes(count);
    }
    expect(h.lifecycle.onFailed).not.toHaveBeenCalled();
    if (count) {
      const request = expect.objectContaining({
        blockRef: target.ref,
        agentEndpointId: "endpoint-windows",
        effectiveExecutor: { name: "codex", agentId: "codex" }
      });
      expect(h.startWorkspaceExecution).toHaveBeenCalledWith(request);
      expect(h.dispatch).toHaveBeenCalledWith(request);
      expect(h.followWorkspaceExecution).toHaveBeenCalledWith(
        expect.objectContaining({ blockRef: target.ref, sessionId: "SESSION-0001" })
      );
    }
    expect(h.readBridgeAvailability).toHaveBeenCalledTimes(count && input.project ? 2 : 0);
    if (count && input.project) {
      expect(h.previewClaimNext).toHaveBeenCalledExactlyOnceWith(expect.anything(), input.scope);
    } else {
      expect(h.previewClaimNext).not.toHaveBeenCalled();
      expect(h.readRuntimeAvailability).not.toHaveBeenCalled();
    }
  } finally {
    h.unmount();
  }
}

const paired = {
  ...graph,
  tasks: [
    { ...task, blocks: [target, { ...sibling, status: "completed" as const, dispatchable: false }] }
  ]
};
const blockedPeer = {
  ...base,
  graph: paired,
  endpoints: [...endpoints, offline],
  preferences: { [blockKey(sibling.ref)]: secondary }
};
const remoteTarget = {
  ...blockedPeer,
  preferences: { ...blockedPeer.preferences, [taskPreferenceKey]: remote }
};

describe("workspace Block dispatch", () => {
  beforeAll(async () => {
    const environment = await builtinEnvironments.jsdom.setup(globalThis, {});
    return () => environment.teardown(globalThis);
  });

  it.each([
    online,
    offline
  ])("starts only the local override with peer available=$available", async (peer) => {
    const input = {
      ...remoteTarget,
      endpoints: [...endpoints, peer],
      preferences: { ...remoteTarget.preferences, [blockKey(target.ref)]: local }
    };
    expect(checkPlan(input)).toEqual({ kind: "local_scope", scope });
    await checkStart(input, "local");
  });

  it("inherits a remote Task preference without starting the offline peer", async () => {
    expect(checkPlan(remoteTarget)).toMatchObject({
      kind: "coordinated_block",
      selection: { block: target, endpoint: remoteEndpoint }
    });
    await checkStart(remoteTarget, "remote");
  });

  it("requires a remote-only target selection but ignores an unassigned sibling", async () => {
    const input = {
      ...base,
      graph: paired,
      project: null,
      remoteCanvas,
      endpoints: [remoteEndpoint],
      preferences: { [remoteAgentEndpointPreferenceKey({ ...remoteCanvas, scope })]: remote }
    };
    expect(checkPlan(input)).toMatchObject({
      kind: "coordinated_block",
      selection: { block: target, endpoint: remoteEndpoint }
    });
    await checkStart(input, "remote");
    const peerInput = { ...input, scope: { kind: "block" as const, blockRef: sibling.ref } };
    const reason = "agent_endpoint_selection_missing:T-001#B-002";
    expect(checkPlan(peerInput)).toEqual({ kind: "rejected", reason });
    await checkStart(peerInput, "none", reason);
  });

  it.each([
    { preference: secondary, reason: "agent_endpoint_unavailable:T-001#B-001:Peer:host_offline" },
    {
      preference: missing,
      reason: "agent_endpoint_unknown:T-001#B-001:remote:gone:agent_endpoint_unknown"
    },
    {
      preference: remote,
      reason: "agent_endpoint_unavailable:T-001#B-001:Codex:agent_endpoint_incompatible",
      incompatible: true
    },
    {
      preference: { kind: "local" as const, executorName: "grok" },
      reason: "agent_endpoint_preference_mismatch:T-001#B-001:grok->codex"
    },
    { preference: null, reason: "agent_endpoint_selection_missing:T-001#B-001" }
  ])("reports only $reason without sending an execution command", async ({
    preference,
    reason,
    incompatible
  }) => {
    const input = {
      ...blockedPeer,
      ...(preference
        ? { preferences: { ...blockedPeer.preferences, [blockKey(target.ref)]: preference } }
        : { project: null, remoteCanvas, preferences: {} }),
      ...(incompatible
        ? { endpoints: [localEndpoint, { ...remoteEndpoint, capabilities: [] }, offline] }
        : {})
    };
    expect(checkPlan(input)).toEqual({ kind: "rejected", reason });
    await checkStart(input, "none", reason);
    for (const locale of ["en", "zh-CN"] as const) {
      const message = formatAgentEndpointRunError(reason, createTranslator(locale));
      expect(message).toContain(`[${reason}]`);
      expect(message.split("[")[0]).toContain(target.ref);
      expect(message).not.toContain(sibling.ref);
    }
  });

  it("ignores an unknown full ref even when the short id exists", async () => {
    const input = { ...blockedPeer, scope: { kind: "block" as const, blockRef: "T-099#B-001" } };
    expect(checkPlan(input)).toEqual({ kind: "noop" });
    await checkStart(input, "none");
  });

  it.each<DesktopAutoRunScope>([
    { kind: "task", taskId: task.taskId },
    { kind: "project" }
  ])("preflights all $kind endpoints before starting", async (group) => {
    const reason = "agent_endpoint_unavailable:T-001#B-002:Peer:host_offline";
    const invalid = { ...blockedPeer, scope: group };
    expect(checkPlan(invalid)).toEqual({ kind: "rejected", reason });
    await checkStart(invalid, "none", reason);
    const allLocal = { ...invalid, preferences: {} };
    expect(checkPlan(allLocal)).toEqual({ kind: "local_scope", scope: group });
    await checkStart(allLocal, "local");
    const mixed = { ...invalid, preferences: { [blockKey(target.ref)]: remote } };
    const plan = checkPlan(mixed);
    expect(plan.kind).toBe("coordinated_scope");
    if (plan.kind !== "coordinated_scope") return;
    expect(
      [...plan.selectionByBlockRef].map(([ref, selection]) => [ref, selection.endpoint.id])
    ).toEqual([
      [target.ref, remoteEndpoint.id],
      [sibling.ref, localEndpoint.id]
    ]);
    await checkStart(mixed, "remote");
  });

  it("stops only the selected remote session while a follow is pending", async () => {
    const h = renderScope(remoteTarget);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const following = new Promise<void>((resolve) => {
      h.waitForTerminal.mockImplementationOnce(async () => {
        resolve();
        await pending;
        return operation("completed");
      });
    });
    try {
      await act(async () => {
        const run = h.result.current(scope);
        await following;
        await h.result.current.stop();
        release();
        await run;
      });
      expect(h.startWorkspaceExecution).toHaveBeenCalledOnce();
      expect(h.dispatch).toHaveBeenCalledOnce();
      expect(h.cancelWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          blockRef: target.ref,
          agentEndpointId: "endpoint-windows",
          sessionId: "SESSION-0001"
        })
      );
      expect(h.cancelStart).not.toHaveBeenCalled();
      expect(h.readBridgeAvailability).toHaveBeenCalledOnce();
      expect(h.initializeWorkspaceCanvasRuntime).not.toHaveBeenCalled();
      expect(h.startLocal).not.toHaveBeenCalled();
      expect(h.stopLocal).not.toHaveBeenCalled();
      expect(h.lifecycle.onCancelled).toHaveBeenCalledOnce();
      expect(h.lifecycle.onCompleted).not.toHaveBeenCalled();
      expect(h.lifecycle.onFailed).not.toHaveBeenCalled();
      expect(h.setError).not.toHaveBeenCalled();
    } finally {
      release();
      h.unmount();
    }
  });

  it.each([
    "failed",
    "cancelled"
  ] as const)("never starts a peer after the target ends as %s", async (state) => {
    const h = renderScope(remoteTarget, operation(state));
    try {
      await act(() => h.result.current(scope));
      expect(h.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ blockRef: target.ref, agentEndpointId: "endpoint-windows" })
      );
      expect(h.startLocal).not.toHaveBeenCalled();
      expect(h.readBridgeAvailability).toHaveBeenCalledOnce();
      expect(h.initializeWorkspaceCanvasRuntime).not.toHaveBeenCalled();
      expect(h.cancelStart).not.toHaveBeenCalled();
      expect(h.cancelWorkspaceExecution).not.toHaveBeenCalled();
      expect(h.stopLocal).not.toHaveBeenCalled();
      expect(h.lifecycle.onCompleted).not.toHaveBeenCalled();
      expect(h.lifecycle.onCancelled).toHaveBeenCalledTimes(state === "cancelled" ? 1 : 0);
      const errors = state === "failed" ? [["remote_agent_block_failed:T-001#B-001"]] : [];
      expect(h.setError.mock.calls).toEqual(errors);
      expect(h.lifecycle.onFailed.mock.calls).toEqual(errors);
    } finally {
      h.unmount();
    }
  });
});
