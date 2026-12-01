import { stat } from "node:fs/promises";
import { resolvePackagePromptTargets } from "../package/promptInventory.js";
import type { PlanGraphCommand, UpdateTaskFieldsCommand } from "./commands.js";
import { sha256Hex } from "./hash.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";

export type CanvasTaskPromptEdit = UpdateTaskFieldsCommand & { fields: { promptMarkdown: string } };

export function isCanvasTaskPromptEdit(command: PlanGraphCommand): command is CanvasTaskPromptEdit {
  return (
    command.type === "updateTaskFields" &&
    typeof command.fields.promptMarkdown === "string" &&
    Object.entries(command.fields).every(
      ([field, value]) =>
        value === undefined || field === "promptMarkdown" || field === "basePromptHash"
    )
  );
}

export async function writtenTaskPromptPaths(
  loaded: LoadedPlanGraphPackage,
  command: CanvasTaskPromptEdit
) {
  const prompt = loaded.graph.tasks.get(command.taskId)?.promptRef.path;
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

export function withTaskPromptText(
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
  if (!isCanvasTaskPromptEdit(command))
    return { promptPaths: [], promptMarkdownByPath: loaded.promptMarkdownByPath };
  const promptPaths = await writtenTaskPromptPaths(loaded, command);
  return {
    promptPaths,
    promptMarkdownByPath: withTaskPromptText(
      loaded.promptMarkdownByPath,
      promptPaths,
      command.fields.promptMarkdown
    )
  };
}

export function matchesTaskPromptRetry(
  command: CanvasTaskPromptEdit,
  retry: PlanGraphCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[] | undefined,
  sourceVersion: string,
  targetVersion: string
) {
  if (
    !isCanvasTaskPromptEdit(retry) ||
    !inverse ||
    Array.isArray(inverse) ||
    !isCanvasTaskPromptEdit(inverse) ||
    retry.taskId !== command.taskId ||
    retry.fields.promptMarkdown !== command.fields.promptMarkdown
  )
    return false;
  const version = retry.baseGraphVersion;
  const hash = retry.fields.basePromptHash;
  const matchesBase = (graphVersion: string | undefined, promptHash: string | undefined) =>
    (version === undefined || version === graphVersion) &&
    (hash === undefined || hash === promptHash);
  return (
    matchesBase(command.baseGraphVersion, command.fields.basePromptHash) ||
    matchesBase(sourceVersion, sha256Hex(inverse.fields.promptMarkdown)) ||
    matchesBase(targetVersion, sha256Hex(command.fields.promptMarkdown))
  );
}
