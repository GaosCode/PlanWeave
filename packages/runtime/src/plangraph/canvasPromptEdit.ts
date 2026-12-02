import { stat } from "node:fs/promises";
import { resolvePackagePromptTargets } from "../package/promptInventory.js";
import type { PlanGraphCommand } from "./commands.js";
import { sha256Hex } from "./hash.js";
import type { CanvasFieldEditCommand } from "./ports.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";

export function canvasFieldEdit(command: PlanGraphCommand): CanvasFieldEditCommand | undefined {
  if (command.type === "updateTaskPrompt" || command.type === "updateBlockPrompt") {
    const fields = {
      promptMarkdown: command.promptMarkdown,
      basePromptHash: command.basePromptHash
    };
    return command.type === "updateTaskPrompt"
      ? {
          type: "updateTaskFields",
          taskId: command.taskId,
          fields,
          baseGraphVersion: command.baseGraphVersion
        }
      : {
          type: "updateBlockFields",
          blockRef: command.blockRef,
          fields,
          baseGraphVersion: command.baseGraphVersion
        };
  }
  if (command.type !== "updateTaskFields" && command.type !== "updateBlockFields") return;
  if (
    (typeof command.fields.title === "string" ||
      typeof command.fields.promptMarkdown === "string" ||
      (command.type === "updateTaskFields" && Array.isArray(command.fields.acceptance))) &&
    Object.entries(command.fields).every(
      ([key, value]) =>
        value === undefined ||
        key === "title" ||
        key === "promptMarkdown" ||
        key === "basePromptHash" ||
        (command.type === "updateTaskFields" &&
          (key === "acceptance" ||
            (key === "executor" && command.fields.promptMarkdown !== undefined)))
    )
  )
    return command;
}

export function canvasFieldEditRef(command: CanvasFieldEditCommand): string {
  return command.type === "updateTaskFields" ? command.taskId : command.blockRef;
}

export async function writtenPromptPaths(
  loaded: LoadedPlanGraphPackage,
  command: CanvasFieldEditCommand
) {
  const prompt =
    command.type === "updateTaskFields"
      ? loaded.graph.tasks.get(command.taskId)?.promptRef.path
      : loaded.graph.blocks.get(command.blockRef)?.promptRef.path;
  if (!prompt || !loaded.promptMarkdownByPath.has(prompt)) return [];
  const targets = await resolvePackagePromptTargets(
    loaded.workspace.packageDir,
    loaded.promptMarkdownByPath.keys()
  );
  const file = targets.paths.get(prompt);
  if (!file) return [];
  const source = await stat(file, { bigint: true });
  if (!source.isFile()) return [];
  const written = new Set([file]);
  if (source.nlink !== 1n) {
    const text = loaded.promptMarkdownByPath.get(prompt);
    for (const [path, target] of targets.paths) {
      if (written.has(target) || loaded.promptMarkdownByPath.get(path) !== text) continue;
      const candidate = await stat(target, { bigint: true });
      if (!candidate.isFile() || candidate.nlink === 1n) continue;
      if (source.dev <= 0n || source.ino <= 0n || candidate.dev <= 0n || candidate.ino <= 0n)
        return [];
      if (source.dev === candidate.dev && source.ino === candidate.ino) written.add(target);
    }
  }
  return [...targets.paths].filter(([, target]) => written.has(target)).map(([path]) => path);
}

export function withPromptText(
  prompts: ReadonlyMap<string, string>,
  paths: string[],
  markdown: string
) {
  const updated = new Map(prompts);
  for (const path of paths) updated.set(path, markdown);
  return updated;
}

export async function canvasEditTargetPrompts(
  loaded: LoadedPlanGraphPackage,
  command: PlanGraphCommand
) {
  const edit = canvasFieldEdit(command);
  if (edit?.fields.promptMarkdown === undefined)
    return { promptPaths: [], promptMarkdownByPath: loaded.promptMarkdownByPath };
  const promptPaths = await writtenPromptPaths(loaded, edit);
  return {
    promptPaths,
    promptMarkdownByPath: withPromptText(
      loaded.promptMarkdownByPath,
      promptPaths,
      edit.fields.promptMarkdown
    )
  };
}

export function matchesPromptRetryBase(
  command: CanvasFieldEditCommand,
  retry: CanvasFieldEditCommand,
  sourceMarkdown: string,
  targetMarkdown: string,
  sourceVersion: string,
  targetVersion: string,
  partialVersion?: string
) {
  const version = retry.baseGraphVersion;
  const hash = retry.fields.basePromptHash;
  const matchesBase = (graphVersion: string | undefined, promptHash: string | undefined) =>
    (version === undefined || version === graphVersion) &&
    (hash === undefined || hash === promptHash);
  return (
    matchesBase(command.baseGraphVersion, command.fields.basePromptHash) ||
    matchesBase(sourceVersion, sha256Hex(sourceMarkdown)) ||
    matchesBase(targetVersion, sha256Hex(targetMarkdown)) ||
    (partialVersion !== undefined && matchesBase(partialVersion, sha256Hex(targetMarkdown)))
  );
}
