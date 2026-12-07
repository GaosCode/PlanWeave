import type { BlockStatus, TaskStatus } from "../../types.js";
import type { ExecutionStatus } from "../../taskManager/executionStatus.js";
import type { RuntimeContext } from "../../taskManager/runtimeContext.js";
import type {
  DesktopBlockPreview,
  DesktopGraphEdgeViewModel,
  DesktopTaskException,
  DesktopTaskNodeViewModel
} from "../../desktop/types.js";
import type { PlanGraph, PlanGraphBlockNode, PlanGraphTaskNode } from "../domain/types.js";

export type PlanGraphViewProjection = {
  graphVersion: string;
  tasks: DesktopTaskNodeViewModel[];
  edges: DesktopGraphEdgeViewModel[];
};

type GraphProjectionRuntime = Pick<RuntimeContext, "manifest">;

type BlockStatuses = ReadonlyMap<string, ExecutionStatus["blocks"][number]>;
type TaskStatuses = ReadonlyMap<string, ExecutionStatus["tasks"][number]>;

function indexFirstByKey<T>(
  items: readonly T[],
  keyOf: (item: T) => string
): ReadonlyMap<string, T> {
  const index = new Map<string, T>();
  for (const item of items) {
    const key = keyOf(item);
    if (!index.has(key)) index.set(key, item);
  }
  return index;
}

function blockStatus(
  statuses: BlockStatuses | undefined,
  ref: string
): Pick<ExecutionStatus["blocks"][number], "status" | "reason" | "remoteExecution"> {
  if (!statuses) {
    return { status: "planned", reason: null, remoteExecution: null };
  }
  const block = statuses.get(ref);
  if (block === undefined) {
    throw new Error(
      `Internal runtime invariant violated: missing block status for '${ref}' in execution status.`
    );
  }
  return {
    status: block.status,
    reason: block.reason ?? null,
    remoteExecution: block.remoteExecution
  };
}

function taskStatus(statuses: TaskStatuses | undefined, taskId: string): TaskStatus {
  if (!statuses) {
    return "planned";
  }
  const task = statuses.get(taskId);
  if (task === undefined) {
    throw new Error(
      `Internal runtime invariant violated: missing task status for '${taskId}' in execution status.`
    );
  }
  return task.status;
}

export function exceptionForBlock(
  ref: string,
  status: BlockStatus,
  reason: string | null
): DesktopTaskException | null {
  if (status === "blocked") {
    return { ref, source: "blocked", reason: reason ?? `${ref} is blocked.` };
  }
  if (status === "diverged") {
    return { ref, source: "diverged", reason: reason ?? `${ref} diverged from expected work.` };
  }
  if (status === "needs_changes") {
    return { ref, source: "needs_changes", reason: reason ?? `${ref} needs changes.` };
  }
  return null;
}

function effectiveExecutor(
  task: PlanGraphTaskNode,
  block: PlanGraphBlockNode,
  runtime: GraphProjectionRuntime
): string | null {
  return block.executor ?? task.executor ?? runtime.manifest.execution.defaultExecutor ?? null;
}

function executorLabel(
  task: PlanGraphTaskNode,
  graph: PlanGraph,
  runtime: GraphProjectionRuntime
): string {
  const blockExecutors = new Set(
    task.blockRefs.map((ref) => {
      const block = graph.blocks.get(ref);
      return block
        ? effectiveExecutor(task, block, runtime)
        : (task.executor ?? runtime.manifest.execution.defaultExecutor ?? null);
    })
  );
  if (blockExecutors.size > 1) {
    return "__custom";
  }
  return (
    [...blockExecutors][0] ??
    task.executor ??
    runtime.manifest.execution.defaultExecutor ??
    "manual"
  );
}

function enqueueReadyIndex(ready: number[], index: number): void {
  let slot = ready.length;
  ready.push(index);
  while (slot > 0) {
    const parent = Math.floor((slot - 1) / 2);
    if (ready[parent] <= index) break;
    ready[slot] = ready[parent];
    slot = parent;
  }
  ready[slot] = index;
}

function takeFirstReadyIndex(ready: number[]): number {
  const first = ready[0];
  const last = ready.pop()!;
  if (ready.length === 0) return first;
  let slot = 0;
  while (2 * slot + 1 < ready.length) {
    let child = 2 * slot + 1;
    if (child + 1 < ready.length && ready[child + 1] < ready[child]) child++;
    if (last <= ready[child]) break;
    ready[slot] = ready[child];
    slot = child;
  }
  ready[slot] = last;
  return first;
}

function sortedBlockRefsForTask(graph: PlanGraph, task: PlanGraphTaskNode): string[] {
  const refs = task.blockRefs;
  if (refs.every((ref) => graph.blocks.get(ref)?.dependsOn.length === 0)) return refs;

  const order = new Map(refs.map((ref, index) => [ref, index]));
  if (order.size !== refs.length) return refs;
  if (
    refs.every((ref, index) =>
      graph.blocks
        .get(ref)
        ?.dependsOn.every((dependency) => (order.get(dependency) ?? refs.length) < index)
    )
  ) {
    return refs;
  }
  const pending: number[] = [];
  const dependents: number[][] = refs.map(() => []);
  const ready: number[] = [];
  for (const [index, ref] of refs.entries()) {
    if (!ref) return refs;
    const dependencies = graph.blocks.get(ref)?.dependsOn ?? [];
    pending.push(dependencies.length);
    if (dependencies.length === 0) ready.push(index);
    for (const dependency of dependencies) {
      const prerequisite = order.get(dependency);
      if (prerequisite === undefined) return refs;
      dependents[prerequisite].push(index);
    }
  }

  const sorted: string[] = [];
  while (ready.length > 0) {
    const current = takeFirstReadyIndex(ready);
    sorted.push(refs[current]);
    for (const dependent of dependents[current]) {
      pending[dependent]--;
      if (pending[dependent] === 0) enqueueReadyIndex(ready, dependent);
    }
  }
  return sorted.length === refs.length ? sorted : refs;
}

function blockPreview(
  runtime: GraphProjectionRuntime,
  task: PlanGraphTaskNode,
  block: PlanGraphBlockNode,
  statuses: BlockStatuses | undefined
): DesktopBlockPreview {
  const currentStatus = blockStatus(statuses, block.ref);
  return {
    ref: block.ref,
    blockId: block.blockId,
    type: block.type,
    title: block.title,
    status: currentStatus.status,
    executor: effectiveExecutor(task, block, runtime),
    requiredCapabilities: [...block.requiredCapabilities],
    promptMissing: block.promptRef.contentHash.length === 0,
    exceptionReason: currentStatus.reason,
    // Filled by desktop graph enrichment from claim readiness.
    dispatchable: false,
    remoteExecution: currentStatus.remoteExecution
  };
}

function buildPlanGraphProjection(options: {
  graph: PlanGraph;
  runtime: GraphProjectionRuntime;
  status?: ExecutionStatus;
  taskPromptMarkdownById?: Map<string, string>;
}): PlanGraphViewProjection {
  const { status } = options;
  const taskStatuses = status && indexFirstByKey(status.tasks, (task) => task.taskId);
  const blockStatuses = status && indexFirstByKey(status.blocks, (block) => block.ref);
  const tasks: DesktopTaskNodeViewModel[] = [];
  for (const task of options.graph.tasks.values()) {
    const orderedRefs = sortedBlockRefsForTask(options.graph, task);
    const blocks = orderedRefs
      .map((ref) => options.graph.blocks.get(ref))
      .filter((block): block is PlanGraphBlockNode => block !== undefined)
      .map((block) => blockPreview(options.runtime, task, block, blockStatuses));
    const visibleBlocks = blocks.slice(0, 4);
    const exceptions = blocks
      .map((block) =>
        block.remoteExecution?.status === "stopped"
          ? null
          : exceptionForBlock(block.ref, block.status, block.exceptionReason)
      )
      .filter((item): item is DesktopTaskException => item !== null);
    tasks.push({
      taskId: task.taskId,
      title: task.title,
      status: taskStatus(taskStatuses, task.taskId),
      executor: task.executor,
      executorLabel: executorLabel(task, options.graph, options.runtime),
      promptMarkdown: options.taskPromptMarkdownById?.get(task.taskId) ?? "",
      promptHash: task.promptRef.contentHash,
      promptMissing: task.promptRef.contentHash.length === 0,
      promptPreview: task.promptRef.preview,
      // Filled by desktop graph enrichment from the compiled resource index.
      sharedResources: [],
      blocks,
      blockPreview: visibleBlocks,
      hiddenBlockRefs: orderedRefs.slice(visibleBlocks.length),
      overflowBlockCount: Math.max(0, orderedRefs.length - visibleBlocks.length),
      exceptions
    });
  }

  return {
    graphVersion: options.graph.graphVersion,
    tasks,
    edges: options.graph.edges
      .filter((edge) => edge.type === "taskDependsOn")
      .map((edge) => ({ from: edge.fromTaskId, to: edge.toTaskId, type: "depends_on" }))
  };
}

export function buildPlanGraphViewProjection(options: {
  graph: PlanGraph;
  runtime: GraphProjectionRuntime;
  status: ExecutionStatus;
  taskPromptMarkdownById?: Map<string, string>;
}): PlanGraphViewProjection {
  return buildPlanGraphProjection(options);
}

/** Builds a content-only projection with no RuntimeState-derived fields. */
export function buildPlanGraphContentProjection(options: {
  graph: PlanGraph;
  runtime: GraphProjectionRuntime;
  taskPromptMarkdownById?: Map<string, string>;
}): PlanGraphViewProjection {
  return buildPlanGraphProjection(options);
}
