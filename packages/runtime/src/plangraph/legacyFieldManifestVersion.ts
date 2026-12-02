import { readFile } from "node:fs/promises";
import { manifestSchema } from "../schema/manifest.js";
import { manifestAfterSerialization } from "../graph/manifestFileRepresentation.js";
import {
  applyCanvasFieldEdit,
  canvasFieldRestoration,
  isCanvasGraphEditCommand,
  restoreCanvasFieldEdit,
  verifiedCanvasEditInverse
} from "./canvasGraphEdit.js";
import { canvasFieldEdit, withPromptText, writtenPromptPaths } from "./canvasPromptEdit.js";
import { graphVersionFromPackageFingerprint, packageFingerprintFromContent } from "./hash.js";
import type { PlanGraphOperationLogEntry } from "./ports.js";
import type { PlanGraphCommand } from "./commands.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";
import type { PlanPackageManifest } from "../types.js";

function* missingPolicies(manifest: PlanPackageManifest) {
  const refs = manifest.nodes.flatMap((node) =>
    node.blocks
      .filter((block) => block.type === "implementation" && !Object.hasOwn(block, "parallel"))
      .map((block) => `${node.id}#${block.id}`)
  );
  if (!refs.length) return;
  yield refs;
  for (const ref of refs) if (refs.length > 1) yield [ref];
  for (let size = 2; size < refs.length; size++) {
    const indexes = Array.from({ length: size }, (_, i) => i);
    while (true) {
      yield indexes.map((i) => refs[i]);
      let i = size - 1;
      while (i >= 0 && indexes[i] === refs.length - size + i) i--;
      if (i < 0) break;
      indexes[i]++;
      for (let j = i + 1; j < size; j++) indexes[j] = indexes[j - 1] + 1;
    }
  }
}

export async function legacyFieldEditSource(
  loaded: LoadedPlanGraphPackage,
  command: PlanGraphCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  recordedSource: string,
  recordedTarget: string
): Promise<string | undefined> {
  if (!isCanvasGraphEditCommand(command)) return;
  const forward = canvasFieldEdit(command);
  const restoration = canvasFieldRestoration(inverse);
  if (!forward || !restoration) return;
  const paths =
    forward.fields.promptMarkdown === undefined ? [] : await writtenPromptPaths(loaded, forward);
  return proveEndpoints(
    loaded,
    command,
    inverse,
    paths,
    recordedSource,
    recordedTarget,
    "legacy target"
  );
}

function proveEndpoints(
  loaded: Pick<LoadedPlanGraphPackage, "manifest" | "promptMarkdownByPath">,
  command: PlanGraphCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  paths: string[],
  recordedSource: string,
  recordedTarget: string,
  legacy: "legacy source" | "legacy target"
) {
  if (!isCanvasGraphEditCommand(command)) return;
  const restoration = canvasFieldRestoration(inverse);
  if (!restoration) return;
  const { edit: back, overrides } = restoration;
  const version = (manifest: PlanPackageManifest, prompts: ReadonlyMap<string, string>) =>
    graphVersionFromPackageFingerprint(packageFingerprintFromContent(manifest, prompts));
  const originalPrompts =
    back.fields.promptMarkdown === undefined
      ? loaded.promptMarkdownByPath
      : withPromptText(loaded.promptMarkdownByPath, paths, back.fields.promptMarkdown);
  try {
    const restored = restoreCanvasFieldEdit(loaded.manifest, back, overrides).nextManifest;
    const semanticSource = manifestAfterSerialization(restored);
    const source = version(semanticSource, originalPrompts);
    if (!verifiedCanvasEditInverse(command, inverse, loaded, source, paths)) return;
    if (
      legacy === "legacy source" &&
      (source === recordedSource ||
        version(loaded.manifest, loaded.promptMarkdownByPath) !== recordedTarget)
    )
      return;
    const base = legacy === "legacy source" ? semanticSource : loaded.manifest;
    const bytes =
      Buffer.byteLength(JSON.stringify(base)) +
      [...loaded.promptMarkdownByPath.values()].reduce(
        (total, text) => total + Buffer.byteLength(text),
        0
      );
    let attempts = Math.max(1, Math.floor((32 * 1024 * 1024) / Math.max(1, bytes)));
    for (const missing of missingPolicies(base)) {
      if (attempts-- === 0) return;
      const refs = new Set(missing);
      const candidate = {
        ...base,
        nodes: base.nodes.map((task) => ({
          ...task,
          blocks: task.blocks.map((block) =>
            refs.has(`${task.id}#${block.id}`) ? { ...block, parallel: undefined } : block
          )
        }))
      };
      if (legacy === "legacy source") {
        if (version(candidate, originalPrompts) === recordedSource) return source;
      } else if (version(candidate, loaded.promptMarkdownByPath) === recordedTarget) {
        const original = restoreCanvasFieldEdit(candidate, back, overrides).nextManifest;
        if (version(original, originalPrompts) === recordedSource) return source;
      }
    }
  } catch {
    return undefined;
  }
}

export async function legacyCommittedFieldSource(
  loaded: LoadedPlanGraphPackage,
  entry: Pick<
    PlanGraphOperationLogEntry,
    "command" | "inverse" | "graphVersionBefore" | "graphVersionAfter" | "sourceManifestText"
  >,
  direction: "undo" | "redo"
) {
  const forward = canvasFieldEdit(entry.command);
  if (!forward || entry.sourceManifestText !== undefined) return;
  const paths =
    forward.fields.promptMarkdown === undefined ? [] : await writtenPromptPaths(loaded, forward);
  let target = loaded;
  if (direction === "redo") {
    try {
      const manifest = manifestAfterSerialization(
        applyCanvasFieldEdit(loaded.manifest, forward).nextManifest
      );
      const promptMarkdownByPath =
        forward.fields.promptMarkdown === undefined
          ? loaded.promptMarkdownByPath
          : withPromptText(loaded.promptMarkdownByPath, paths, forward.fields.promptMarkdown);
      target = { ...loaded, manifest, promptMarkdownByPath };
    } catch {
      return undefined;
    }
  }
  const source = proveEndpoints(
    target,
    entry.command,
    entry.inverse,
    paths,
    entry.graphVersionBefore,
    entry.graphVersionAfter,
    "legacy source"
  );
  if (source && (direction === "undo" || loaded.graph.graphVersion === source)) return source;
}

export async function legacyPartialFieldTarget(
  loaded: LoadedPlanGraphPackage,
  command: PlanGraphCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  source: string,
  recordedTarget: string
) {
  const forward = canvasFieldEdit(command),
    back = canvasFieldRestoration(inverse)?.edit;
  if (
    !isCanvasGraphEditCommand(command) ||
    !forward ||
    forward.fields.promptMarkdown === undefined ||
    back?.fields.promptMarkdown === undefined
  )
    return;
  const paths = await writtenPromptPaths(loaded, forward);
  if (
    !paths.length ||
    !paths.every((path) => loaded.promptMarkdownByPath.get(path) === forward.fields.promptMarkdown)
  )
    return;
  const version = (manifest: PlanPackageManifest, prompts: ReadonlyMap<string, string>) =>
    graphVersionFromPackageFingerprint(packageFingerprintFromContent(manifest, prompts));
  if (
    version(
      loaded.manifest,
      withPromptText(loaded.promptMarkdownByPath, paths, back.fields.promptMarkdown)
    ) !== source
  )
    return;
  const oldTarget = manifestSchema.parse(
    applyCanvasFieldEdit(loaded.manifest, forward).nextManifest
  );
  if (version(oldTarget, loaded.promptMarkdownByPath) !== recordedTarget) return;
  const target = manifestAfterSerialization(oldTarget);
  const text = await readFile(loaded.workspace.manifestFile, "utf8");
  if (
    !verifiedCanvasEditInverse(
      command,
      inverse,
      { manifest: target, promptMarkdownByPath: loaded.promptMarkdownByPath },
      source,
      paths,
      text
    )
  )
    return;
  return { graphVersion: version(target, loaded.promptMarkdownByPath), text };
}
