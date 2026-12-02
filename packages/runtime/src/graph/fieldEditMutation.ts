import { parseBlockRef } from "./compileTaskGraph.js";
import { userRequiredCapabilitiesSchema } from "@planweave-ai/agent-host-protocol/browser";
import { manifestBlockSchema, manifestNodeSchema } from "../schema/manifest.js";
import {
  buildPlanPackageManifestChangeMutation,
  writePromptSideEffects,
  type PlanPackageGraphMutation
} from "./mutation.js";
import type {
  BlockType,
  ManifestBlock,
  ManifestImplementationBlock,
  ManifestReviewBlock,
  ManifestTaskNode,
  PlanPackageManifest,
  ReviewHookDefinition
} from "../types.js";

export type PlanPackageTaskFieldEditInput = {
  taskId: string;
  title?: string;
  promptMarkdown?: string;
  executor?: string | null;
  acceptance?: string[];
};

export type PlanPackageTaskFieldEditMutation = PlanPackageGraphMutation & {
  taskId: string;
  updatedFields: string[];
};

export type PlanPackageBlockFieldEditInput = {
  blockRef: string;
  title?: string;
  promptMarkdown?: string;
  executor?: string | null;
  dependsOn?: string[];
  sharedResources?: string[];
  requiredCapabilities?: string[];
  reviewRequired?: boolean;
  maxFeedbackCycles?: number;
  reviewHook?: ReviewHookDefinition | null;
};

export type PlanPackageBlockFieldEditMutation = PlanPackageGraphMutation & {
  blockRef: string;
  taskId: string;
  blockId: string;
  blockType: BlockType;
  updatedFields: string[];
};

export type PlanPackageExecutionPolicyFieldEditInput = {
  defaultExecutor?: string | null;
  parallelEnabled?: boolean;
  maxConcurrent?: number;
};

function nonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${field} must not be empty.`);
  }
  return trimmed;
}

function optionalText(value: string | null): string | undefined {
  if (value === null) {
    return undefined;
  }
  return nonEmpty(value, "executor");
}

export function normalizeTaskAcceptance(criteria: string[]): string[] {
  return criteria.map((criterion) => criterion.trim());
}

function validatedTaskAcceptance(criteria: string[]): string[] {
  const normalized = normalizeTaskAcceptance(criteria);
  if (normalized.length === 0) throw new Error("acceptance must include at least one item.");
  const emptyIndex = normalized.indexOf("");
  if (emptyIndex !== -1) throw new Error(`acceptance[${emptyIndex}] must not be empty.`);
  return normalized;
}

function stringArray(value: string[], field: string): string[] {
  return value.map((item, index) => nonEmpty(item, `${field}[${index}]`));
}

function normalizeMaxFeedbackCycles(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("maxFeedbackCycles must be a non-negative integer.");
  }
  return value;
}

function requireTask(manifest: PlanPackageManifest, taskId: string): ManifestTaskNode {
  const task = manifest.nodes.find((node) => node.type === "task" && node.id === taskId);
  if (!task || task.type !== "task") {
    throw new Error(`Task '${taskId}' does not exist.`);
  }
  return task;
}

function replaceTask(manifest: PlanPackageManifest, task: ManifestTaskNode): PlanPackageManifest {
  return {
    ...manifest,
    nodes: manifest.nodes.map((node) => (node.type === "task" && node.id === task.id ? task : node))
  };
}

export function buildPlanPackageExecutionPolicyFieldEditManifest(
  manifest: PlanPackageManifest,
  input: PlanPackageExecutionPolicyFieldEditInput
): PlanPackageManifest {
  if (
    input.defaultExecutor === undefined &&
    input.parallelEnabled === undefined &&
    input.maxConcurrent === undefined
  ) {
    throw new Error("At least one execution policy field must be provided.");
  }
  if (
    input.maxConcurrent !== undefined &&
    (!Number.isInteger(input.maxConcurrent) || input.maxConcurrent < 1)
  ) {
    throw new Error("maxConcurrent must be a positive integer.");
  }

  const nextManifest: PlanPackageManifest = {
    ...manifest,
    execution: {
      ...manifest.execution,
      ...(input.defaultExecutor === undefined
        ? {}
        : input.defaultExecutor === null
          ? { defaultExecutor: undefined }
          : { defaultExecutor: input.defaultExecutor }),
      parallel: {
        ...manifest.execution.parallel,
        enabled: input.parallelEnabled ?? manifest.execution.parallel.enabled,
        maxConcurrent: input.maxConcurrent ?? manifest.execution.parallel.maxConcurrent
      }
    }
  };
  if (input.defaultExecutor === null) {
    delete nextManifest.execution.defaultExecutor;
  }
  return nextManifest;
}

function editImplementationBlock(
  block: ManifestImplementationBlock,
  input: Pick<PlanPackageBlockFieldEditInput, "sharedResources" | "requiredCapabilities">
): { block: ManifestImplementationBlock; fields: string[] } {
  const fields: string[] = [];
  let next = block;
  if (input.sharedResources !== undefined) {
    const sharedResources = [
      ...new Set(input.sharedResources.map((resource) => nonEmpty(resource, "shared resource")))
    ];
    next = {
      ...next,
      ...(sharedResources.length === 0
        ? { parallel: undefined }
        : { parallel: { sharedResources } })
    };
    if (sharedResources.length === 0) {
      delete next.parallel;
    }
    fields.push("parallel.sharedResources");
  }
  if (input.requiredCapabilities !== undefined) {
    const requiredCapabilities = userRequiredCapabilitiesSchema.parse(input.requiredCapabilities);
    next = {
      ...next,
      ...(requiredCapabilities.length === 0
        ? { requirements: undefined }
        : { requirements: { capabilities: requiredCapabilities } })
    };
    if (requiredCapabilities.length === 0) {
      delete next.requirements;
    }
    fields.push("requirements.capabilities");
  }
  return { block: next, fields };
}

function editReviewBlock(
  block: ManifestReviewBlock,
  input: Pick<PlanPackageBlockFieldEditInput, "reviewRequired" | "maxFeedbackCycles" | "reviewHook">
): { block: ManifestReviewBlock; fields: string[] } {
  const fields: string[] = [];
  let next = block;
  if (input.reviewRequired !== undefined) {
    next = { ...next, review: { ...next.review, required: input.reviewRequired } };
    fields.push("review.required");
  }
  if (input.maxFeedbackCycles !== undefined) {
    next = {
      ...next,
      review: {
        ...next.review,
        maxFeedbackCycles: normalizeMaxFeedbackCycles(input.maxFeedbackCycles)
      }
    };
    fields.push("review.maxFeedbackCycles");
  }
  if (input.reviewHook !== undefined) {
    next = { ...next, review: { ...next.review, hook: input.reviewHook } };
    fields.push("review.hook");
  }
  return { block: next, fields };
}

function ensureBlockFieldCompatibility(
  block: ManifestBlock,
  input: PlanPackageBlockFieldEditInput
): void {
  if (block.type !== "implementation" && input.sharedResources !== undefined) {
    throw new Error("parallel fields can only be edited on implementation blocks.");
  }
  if (block.type !== "implementation" && input.requiredCapabilities !== undefined) {
    throw new Error("capability requirements can only be edited on implementation blocks.");
  }
  if (
    block.type !== "review" &&
    (input.reviewRequired !== undefined ||
      input.maxFeedbackCycles !== undefined ||
      input.reviewHook !== undefined)
  ) {
    throw new Error("review fields can only be edited on review blocks.");
  }
}

export function buildPlanPackageTaskFieldEditMutation(
  manifest: PlanPackageManifest,
  input: PlanPackageTaskFieldEditInput
): PlanPackageTaskFieldEditMutation {
  return taskFieldEditMutation(manifest, input);
}

export function buildPlanPackageTaskFieldRestoreMutation(
  manifest: PlanPackageManifest,
  taskId: string,
  fields: Pick<
    PlanPackageTaskFieldEditInput,
    "title" | "acceptance" | "promptMarkdown" | "executor"
  >,
  blockExecutors?: ReadonlyMap<string, string>
): PlanPackageTaskFieldEditMutation {
  return taskFieldEditMutation(manifest, { taskId, ...fields }, true, blockExecutors);
}

function taskFieldEditMutation(
  manifest: PlanPackageManifest,
  input: PlanPackageTaskFieldEditInput,
  restoreFields = false,
  blockExecutors?: ReadonlyMap<string, string>
): PlanPackageTaskFieldEditMutation {
  const task = requireTask(manifest, input.taskId);
  const updatedFields: string[] = [];
  let nextTask: ManifestTaskNode = task;
  if (input.title !== undefined) {
    const title = restoreFields
      ? manifestNodeSchema.shape.title.parse(input.title)
      : nonEmpty(input.title, "title");
    nextTask = { ...nextTask, title };
    updatedFields.push("title");
  }
  if (input.promptMarkdown !== undefined) {
    updatedFields.push("prompt");
  }
  if (input.executor !== undefined) {
    const executor = restoreFields ? (input.executor ?? undefined) : optionalText(input.executor);
    nextTask = {
      ...nextTask,
      blocks: nextTask.blocks.map(({ executor: _previous, ...block }) => {
        const original = blockExecutors?.get(block.id);
        return original === undefined ? block : { ...block, executor: original };
      })
    };
    if (executor === undefined) delete nextTask.executor;
    else nextTask.executor = executor;
    updatedFields.push("executor");
  }
  if (input.acceptance !== undefined) {
    const acceptance = restoreFields
      ? manifestNodeSchema.shape.acceptance.parse(input.acceptance)
      : validatedTaskAcceptance(input.acceptance);
    nextTask = { ...nextTask, acceptance };
    updatedFields.push("acceptance");
  }
  if (updatedFields.length === 0) {
    throw new Error("edit-task requires at least one field to update.");
  }
  return {
    ...buildPlanPackageManifestChangeMutation(manifest, replaceTask(manifest, nextTask), {
      affectedTasks: input.promptMarkdown === undefined ? [] : [input.taskId],
      sideEffects: writePromptSideEffects(nextTask.prompt, input.promptMarkdown)
    }),
    taskId: input.taskId,
    updatedFields
  };
}

export function buildPlanPackageBlockFieldEditMutation(
  manifest: PlanPackageManifest,
  input: PlanPackageBlockFieldEditInput
): PlanPackageBlockFieldEditMutation {
  return blockFieldEditMutation(manifest, input);
}

export function buildPlanPackageBlockFieldRestoreMutation(
  manifest: PlanPackageManifest,
  blockRef: string,
  fields: Pick<PlanPackageBlockFieldEditInput, "title" | "promptMarkdown">
): PlanPackageBlockFieldEditMutation {
  return blockFieldEditMutation(manifest, { blockRef, ...fields }, true);
}

function blockFieldEditMutation(
  manifest: PlanPackageManifest,
  input: PlanPackageBlockFieldEditInput,
  restoreTitle = false
): PlanPackageBlockFieldEditMutation {
  const { taskId, blockId } = parseBlockRef(input.blockRef);
  const task = requireTask(manifest, taskId);
  const block = task.blocks.find((item) => item.id === blockId);
  if (!block) {
    throw new Error(`Block '${input.blockRef}' does not exist.`);
  }
  ensureBlockFieldCompatibility(block, input);

  const updatedFields: string[] = [];
  let nextBlock: ManifestBlock = block;
  if (input.title !== undefined) {
    const title = restoreTitle
      ? manifestBlockSchema.parse({ ...block, title: input.title }).title
      : nonEmpty(input.title, "title");
    nextBlock = { ...nextBlock, title };
    updatedFields.push("title");
  }
  if (input.promptMarkdown !== undefined) {
    updatedFields.push("prompt");
  }
  if (input.executor !== undefined) {
    const executor = optionalText(input.executor);
    nextBlock =
      executor === undefined ? { ...nextBlock, executor: undefined } : { ...nextBlock, executor };
    updatedFields.push("executor");
  }
  if (input.dependsOn !== undefined) {
    nextBlock = { ...nextBlock, depends_on: stringArray(input.dependsOn, "dependsOn") };
    updatedFields.push("depends_on");
  }
  if (nextBlock.type === "implementation") {
    const edited = editImplementationBlock(nextBlock, input);
    nextBlock = edited.block;
    updatedFields.push(...edited.fields);
  } else {
    const edited = editReviewBlock(nextBlock, input);
    nextBlock = edited.block;
    updatedFields.push(...edited.fields);
  }
  if (updatedFields.length === 0) {
    throw new Error("edit-block requires at least one field to update.");
  }

  const nextTask: ManifestTaskNode = {
    ...task,
    blocks: task.blocks.map((item) => (item.id === blockId ? nextBlock : item))
  };
  return {
    ...buildPlanPackageManifestChangeMutation(manifest, replaceTask(manifest, nextTask), {
      affectedTasks: input.promptMarkdown === undefined ? [] : [taskId],
      sideEffects: writePromptSideEffects(nextBlock.prompt, input.promptMarkdown)
    }),
    blockRef: input.blockRef,
    taskId,
    blockId,
    blockType: block.type,
    updatedFields
  };
}
