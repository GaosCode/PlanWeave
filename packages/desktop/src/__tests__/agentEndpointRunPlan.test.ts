import { describe, expect, it } from "vitest";
import type { DesktopGraphViewModel, DesktopProjectSummary } from "@planweave-ai/runtime";
import {
  agentEndpointPreferenceKey,
  remoteAgentEndpointPreferenceKey
} from "../renderer/collaboration/agentEndpointPreferences";
import { createAgentEndpointRunPlan } from "../renderer/collaboration/agentEndpointRunPlan";
import {
  buildAgentEndpointCatalog,
  type AvailableAgentEndpoint
} from "../renderer/collaboration/agentEndpointViewModel";

const project: DesktopProjectSummary = {
  projectId: "project-local",
  name: "Project",
  createdAt: "2026-05-23T00:00:00.000Z",
  kind: "external",
  rootPath: "/workspace/project",
  sourceRoot: "/workspace/project",
  workspaceRoot: "/workspace/project/.planweave",
  activeCanvasId: "canvas-main",
  taskCanvases: []
};

const localCodex: AvailableAgentEndpoint = {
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

const remoteGrok: AvailableAgentEndpoint = {
  id: "remote:endpoint-grok",
  source: "remote",
  executorName: "grok",
  displayName: "Grok",
  locationName: "LINANIML",
  available: true,
  unavailableReason: null,
  capabilities: ["acp.grok"],
  remoteEndpointId: "endpoint-grok"
};

const remoteOffline: AvailableAgentEndpoint = {
  ...remoteGrok,
  available: false,
  unavailableReason: "host_offline"
};

function graphWithExecutor(
  executorLabel: string,
  requiredCapabilities: readonly string[] = []
): DesktopGraphViewModel {
  return {
    projectId: "project-local",
    projectTitle: "Project",
    graphVersion: "graph-v1",
    packageFingerprint: "package-v1",
    executorOptions: [executorLabel],
    autoRunPreflightExecutorHint: executorLabel,
    tasks: [
      {
        taskId: "T-001",
        title: "Task",
        status: "ready",
        executor: executorLabel,
        executorLabel,
        promptMarkdown: "# Task",
        promptMissing: false,
        promptPreview: "Task",
        sharedResources: [],
        blocks: [
          {
            ref: "T-001#B-001",
            blockId: "B-001",
            type: "implementation",
            title: "Block",
            status: "ready",
            executor: null,
            requiredCapabilities: [...requiredCapabilities],
            promptMissing: false,
            exceptionReason: null,
            dispatchable: true,
            remoteExecution: null
          }
        ],
        blockPreview: [],
        hiddenBlockRefs: [],
        overflowBlockCount: 0,
        exceptions: []
      }
    ],
    edges: [],
    sharedResourceGroups: [],
    diagnostics: [],
    dirtyPromptRefs: []
  };
}

describe("createAgentEndpointRunPlan preference routing", () => {
  const taskKey = agentEndpointPreferenceKey({
    projectRoot: project.rootPath,
    canvasId: "canvas-main",
    scope: { kind: "task", taskId: "T-001" }
  });

  it.each([
    { siblingFirst: false, endpoint: remoteOffline },
    { siblingFirst: true, endpoint: remoteOffline },
    { siblingFirst: false, endpoint: remoteGrok },
    { siblingFirst: true, endpoint: remoteGrok }
  ])("keeps a local Block local with a completed remote sibling (available=$endpoint.available, siblingFirst=$siblingFirst)", ({
    siblingFirst,
    endpoint
  }) => {
    const graph = graphWithExecutor("codex");
    const [task] = graph.tasks;
    const [target] = task.blocks;
    const sibling = {
      ...target,
      ref: "T-001#B-002",
      blockId: "B-002",
      executor: "grok",
      status: "completed" as const,
      dispatchable: false
    };
    const scope = { kind: "block", blockRef: target.ref } as const;
    const blockKey = (blockRef: string) =>
      agentEndpointPreferenceKey({
        projectRoot: project.rootPath,
        canvasId: "canvas-main",
        scope: { kind: "block", blockRef }
      });
    const input = {
      graph,
      scope,
      endpoints: [localCodex, endpoint],
      preferences: {
        [blockKey(target.ref)]: { kind: "local", executorName: "codex" },
        [blockKey(sibling.ref)]: { kind: "remote", remoteEndpointId: "endpoint-grok" }
      },
      project,
      canvasId: "canvas-main"
    } as const;
    const baseline = createAgentEndpointRunPlan(input);
    expect(baseline).toEqual({ kind: "local_scope", scope });

    const blocks = siblingFirst ? [sibling, target] : [target, sibling];
    expect(
      createAgentEndpointRunPlan({ ...input, graph: { ...graph, tasks: [{ ...task, blocks }] } })
    ).toEqual(baseline);
  });

  it("routes a remote canvas Block without a local project path", () => {
    const remoteCanvas = {
      workspaceId: "workspace-1",
      projectId: "project-server",
      canvasId: "canvas-main"
    };
    const remoteKey = remoteAgentEndpointPreferenceKey({
      ...remoteCanvas,
      scope: { kind: "task", taskId: "T-001" }
    });

    expect(
      createAgentEndpointRunPlan({
        graph: graphWithExecutor("grok"),
        scope: { kind: "block", blockRef: "T-001#B-001" },
        endpoints: [localCodex, remoteGrok],
        preferences: {
          [remoteKey]: { kind: "remote", remoteEndpointId: "endpoint-grok" }
        },
        project: null,
        remoteCanvas,
        canvasId: "canvas-main"
      })
    ).toMatchObject({ kind: "coordinated_block" });
  });

  it("requires an explicit Workspace Endpoint when a remote-only canvas has no preference", () => {
    const remoteCanvas = {
      workspaceId: "workspace-1",
      projectId: "project-server",
      canvasId: "canvas-main"
    };

    expect(
      createAgentEndpointRunPlan({
        graph: graphWithExecutor("grok"),
        scope: { kind: "block", blockRef: "T-001#B-001" },
        endpoints: [remoteGrok],
        preferences: {},
        project: null,
        remoteCanvas,
        canvasId: "canvas-main"
      })
    ).toEqual({
      kind: "rejected",
      reason: "agent_endpoint_selection_missing:T-001#B-001"
    });
  });

  it("rejects a fallback built-in Endpoint when the Block capabilities do not match", () => {
    const remoteCanvas = {
      workspaceId: "workspace-1",
      projectId: "project-server",
      canvasId: "canvas-main"
    };
    const remoteKey = remoteAgentEndpointPreferenceKey({
      ...remoteCanvas,
      scope: { kind: "task", taskId: "T-001" }
    });
    const [remoteCodex] = buildAgentEndpointCatalog({
      logicalExecutors: [],
      remote: [
        {
          schemaVersion: "agent-endpoint/v1",
          endpointId: "endpoint-codex",
          profileId: "codex-acp",
          agentId: "codex",
          displayName: "Codex",
          hostDisplayName: "Mac",
          status: "available",
          capabilities: ["acp.codex"]
        }
      ]
    });

    expect(
      createAgentEndpointRunPlan({
        graph: graphWithExecutor("codex", ["acp.pi"]),
        scope: { kind: "task", taskId: "T-001" },
        endpoints: remoteCodex ? [remoteCodex] : [],
        preferences: {
          [remoteKey]: { kind: "remote", remoteEndpointId: "endpoint-codex" }
        },
        project: null,
        remoteCanvas,
        canvasId: "canvas-main"
      })
    ).toEqual({
      kind: "rejected",
      reason: "agent_endpoint_unavailable:T-001#B-001:Codex:agent_endpoint_incompatible"
    });
  });

  it("rejects mismatch with blockRef, endpoint agent, and manifest executor", () => {
    const plan = createAgentEndpointRunPlan({
      graph: graphWithExecutor("codex"),
      scope: { kind: "task", taskId: "T-001" },
      endpoints: [localCodex, remoteGrok],
      preferences: {
        [taskKey]: { kind: "remote", remoteEndpointId: "endpoint-grok" }
      },
      project,
      canvasId: "canvas-main"
    });

    expect(plan).toEqual({
      kind: "rejected",
      reason: "agent_endpoint_preference_mismatch:T-001#B-001:grok->codex"
    });
  });

  it("rejects unavailable endpoint with blockRef, display source, and reason code", () => {
    const plan = createAgentEndpointRunPlan({
      graph: graphWithExecutor("grok"),
      scope: { kind: "task", taskId: "T-001" },
      endpoints: [localCodex, remoteOffline],
      preferences: {
        [taskKey]: { kind: "remote", remoteEndpointId: "endpoint-grok" }
      },
      project,
      canvasId: "canvas-main"
    });

    expect(plan).toEqual({
      kind: "rejected",
      reason: "agent_endpoint_unavailable:T-001#B-001:Grok:host_offline"
    });
  });

  it("rejects vanished remote preference with structured unknown reason", () => {
    const plan = createAgentEndpointRunPlan({
      graph: graphWithExecutor("grok"),
      scope: { kind: "task", taskId: "T-001" },
      endpoints: [localCodex],
      preferences: {
        [taskKey]: { kind: "remote", remoteEndpointId: "endpoint-gone" }
      },
      project,
      canvasId: "canvas-main"
    });

    expect(plan).toEqual({
      kind: "rejected",
      reason: "agent_endpoint_unknown:T-001#B-001:remote:endpoint-gone:agent_endpoint_unknown"
    });
  });

  it("keeps default_local as local_scope when preference was never set", () => {
    const plan = createAgentEndpointRunPlan({
      graph: graphWithExecutor("codex"),
      scope: { kind: "task", taskId: "T-001" },
      endpoints: [localCodex, remoteGrok],
      preferences: {},
      project,
      canvasId: "canvas-main"
    });

    expect(plan).toEqual({
      kind: "local_scope",
      scope: { kind: "task", taskId: "T-001" }
    });
  });

  it("routes an aligned remote preference to coordinated_scope", () => {
    const plan = createAgentEndpointRunPlan({
      graph: graphWithExecutor("grok"),
      scope: { kind: "task", taskId: "T-001" },
      endpoints: [localCodex, remoteGrok],
      preferences: {
        [taskKey]: { kind: "remote", remoteEndpointId: "endpoint-grok" }
      },
      project,
      canvasId: "canvas-main"
    });

    expect(plan.kind).toBe("coordinated_scope");
    if (plan.kind !== "coordinated_scope") return;
    expect(plan.selectionByBlockRef.get("T-001#B-001")?.endpoint.id).toBe("remote:endpoint-grok");
  });
});
