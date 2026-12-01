import { describe, expect, it, vi } from "vitest";
import type { DesktopGraphViewModel, DesktopLayout } from "@planweave-ai/runtime";
import { workItemKey } from "../shared/collaborationReadModels.js";
import { defaultTaskNodePositions, graphNodes } from "../renderer/graph/flowModel";
import { createTranslator } from "../renderer/i18n";
import type { TaskNodeLabels } from "../renderer/types";

describe("desktop graph flow model", () => {
  it("lays out unsaved task nodes from prerequisites to dependents", () => {
    const graph = graphView(
      ["T-003", "T-001", "T-002"],
      [
        { from: "T-002", to: "T-001", type: "depends_on" },
        { from: "T-003", to: "T-002", type: "depends_on" }
      ]
    );

    const positions = defaultTaskNodePositions(graph);

    expect(positions.get("T-001")?.x).toBeLessThan(positions.get("T-002")?.x ?? 0);
    expect(positions.get("T-002")?.x).toBeLessThan(positions.get("T-003")?.x ?? 0);
  });

  it("keeps independent nodes in manifest order within the same default layer", () => {
    const positions = defaultTaskNodePositions(graphView(["T-003", "T-001", "T-002"], []));

    expect(positions.get("T-003")?.y).toBeLessThan(positions.get("T-001")?.y ?? 0);
    expect(positions.get("T-001")?.y).toBeLessThan(positions.get("T-002")?.y ?? 0);
    expect(
      (positions.get("T-001")?.y ?? 0) - (positions.get("T-003")?.y ?? 0)
    ).toBeGreaterThanOrEqual(360);
    expect(
      (positions.get("T-002")?.y ?? 0) - (positions.get("T-001")?.y ?? 0)
    ).toBeGreaterThanOrEqual(360);
  });

  it("prefers saved desktop layout positions over default dependency positions", () => {
    const graph = graphView(
      ["T-001", "T-002", "T-003"],
      [{ from: "T-002", to: "T-001", type: "depends_on" }]
    );
    const layout: DesktopLayout = {
      version: "desktop-layout/v1",
      projectId: "P-001",
      updatedAt: new Date(0).toISOString(),
      nodes: [{ nodeId: "T-002", x: 999, y: 888 }]
    };

    const nodes = graphNodes(
      graph,
      layout,
      [],
      null,
      vi.fn(() => "local:codex"),
      {},
      {},
      {},
      {},
      labels,
      null,
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      undefined,
      null,
      null,
      { kind: "state_uninitialized" },
      [{ id: "T-001", measured: { width: 720, height: 800 } }]
    );

    expect(nodes.find((node) => node.id === "T-002")?.position).toEqual({ x: 999, y: 888 });
    expect(nodes.find((node) => node.id === "T-001")?.position.x).toBeLessThan(999);
    expect(nodes.find((node) => node.id === "T-003")?.position).toEqual({ x: 80, y: 1020 });
    expect(nodes.find((node) => node.id === "T-001")?.data).not.toHaveProperty("blockRunRecords");
    expect(nodes.find((node) => node.id === "T-001")?.data).not.toHaveProperty(
      "blockReviewAttempts"
    );
    expect(nodes.find((node) => node.id === "T-001")?.data).not.toHaveProperty(
      "blockFeedbackRecords"
    );
    expect(nodes.find((node) => node.id === "T-001")?.data.runtimeOperationsAllowed).toBe(true);
  });

  it("threads shared-resource hints without creating scheduling state", () => {
    const graph = sharedResourceGraph();
    const onResourceHover = vi.fn();
    const noop = vi.fn();
    const nodes = graphNodes(
      graph,
      null,
      [],
      null,
      vi.fn(() => "local:codex"),
      {},
      {},
      {},
      {},
      labels,
      null,
      // 21 task/block callbacks (onTitleChange … onOpenRunRecord)
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      {
        activeResource: "db",
        transitionEpochByResource: {},
        onResourceHover,
        onResourcePin: vi.fn()
      },
      null,
      {
        canvasId: "default",
        countsByWorkItem: {
          [workItemKey({ kind: "task", canvasId: "default", taskId: "T-A" })]: 2,
          [workItemKey({ kind: "block", canvasId: "default", blockRef: "T-A#B-001" })]: 1
        },
        t: createTranslator("en")
      }
    );

    const nodeA = nodes.find((node) => node.id === "T-A");
    const nodeB = nodes.find((node) => node.id === "T-B");
    expect(nodeA?.data.sharedResources).toEqual(["db"]);
    expect(nodeB?.data.sharedResources).toEqual(["db"]);
    expect(nodeA?.data.activeSharedResources).toEqual(new Set(["db"]));
    expect(nodeB?.data.activeSharedResources).toEqual(new Set(["db"]));
    expect(nodeA?.data.resourceHighlighted).toBe(true);
    expect(nodeB?.data.resourceHighlighted).toBe(true);
    expect(nodeA?.data.commentUi?.taskCommentCount).toBe(2);
    expect(nodeA?.data.commentUi?.blockCommentCounts["T-A#B-001"]).toBe(1);
    expect(nodeB?.data.commentUi?.taskCommentCount).toBeNull();
  });
});

const labels: TaskNodeLabels = {
  agent: "Agent",
  blockExecutionSummary: "Block execution summary",
  blockStack: "Block Stack",
  copyAgentPrompt: "Copy agent prompt",
  customExecutor: "Custom executor",
  deleteBlock: "Delete block",
  deleteBlockConfirm: "Delete block?",
  deleteTask: "Delete task",
  deleteTaskConfirm: "Delete task?",
  inspectBlock: "Inspect block",
  inspectTask: "Inspect task",
  exception: "Exception",
  exceptionOverlay: "Exception overlay",
  exceptionReason: (reason) => ({ message: reason, diagnostics: null }),
  diagnostics: "Diagnostics",
  feedbackMarker: "Feedback",
  latestReviewAttempt: "Latest review attempt",
  latestRun: "Latest run",
  more: "More",
  noBlockRecords: "No block records",
  openTaskInFileManager: "Open task in Finder",
  openRecord: "Open record",
  runBlock: "Run block",
  runTask: "Run task",
  savePrompt: "Save prompt",
  currentSavedPrompt: "Currently saved Prompt",
  promptNotSaved: "Prompt not saved",
  selectedBlock: "Selected block",
  selectedTask: "Selected task",
  sourcePrompt: "Source prompt",
  taskException: "Task exception",
  taskPrompt: "Task Prompt",
  title: "Title",
  titleNotSaved: "Title not saved",
  saveTitle: "Save",
  unavailable: "Unavailable",
  sharedResource: "Shared resource",
  sharedResourceActive: "Active shared resource",
  moreResources: (count: number) => `+${count}`,
  assignee: "Assignee"
};

function graphView(
  taskIds: string[],
  edges: DesktopGraphViewModel["edges"]
): DesktopGraphViewModel {
  return {
    projectId: "P-001",
    projectTitle: "Project",
    graphVersion: "pgv-test",
    packageFingerprint: "pkg-test",
    executorOptions: [],
    autoRunPreflightExecutorHint: null,
    tasks: taskIds.map((taskId) => task(taskId)),
    edges,
    sharedResourceGroups: [],
    diagnostics: [],
    dirtyPromptRefs: []
  };
}

function task(taskId: string): DesktopGraphViewModel["tasks"][number] {
  return {
    taskId,
    title: taskId,
    status: "planned",
    executor: null,
    executorLabel: "inherit",
    promptMarkdown: "",
    promptMissing: false,
    promptPreview: "",
    sharedResources: [],
    blocks: [],
    blockPreview: [],
    hiddenBlockRefs: [],
    overflowBlockCount: 0,
    exceptions: []
  };
}

function sharedResourceGraph(): DesktopGraphViewModel {
  return {
    projectId: "P-001",
    projectTitle: "Project",
    graphVersion: "pgv-test",
    packageFingerprint: "pkg-test",
    executorOptions: [],
    autoRunPreflightExecutorHint: null,
    tasks: [
      {
        ...task("T-A"),
        status: "in_progress",
        sharedResources: ["db"],
        blocks: [
          {
            ref: "T-A#B-001",
            blockId: "B-001",
            type: "implementation",
            title: "Hold",
            status: "in_progress",
            executor: null,
            promptMissing: false,
            exceptionReason: null,
            dispatchable: false
          }
        ],
        blockPreview: []
      },
      {
        ...task("T-B"),
        status: "ready",
        sharedResources: ["db"],
        blocks: [
          {
            ref: "T-B#B-001",
            blockId: "B-001",
            type: "implementation",
            title: "Wait",
            status: "ready",
            executor: null,
            promptMissing: false,
            exceptionReason: null,
            dispatchable: true
          }
        ],
        blockPreview: []
      }
    ],
    edges: [],
    sharedResourceGroups: [
      {
        name: "db",
        memberTaskIds: ["T-A", "T-B"],
        memberBlockRefs: ["T-A#B-001", "T-B#B-001"],
        activeBlockRefs: ["T-A#B-001"]
      }
    ],
    diagnostics: [],
    dirtyPromptRefs: []
  };
}
