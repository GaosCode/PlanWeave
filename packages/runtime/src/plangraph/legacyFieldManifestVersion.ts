import { readFile } from "node:fs/promises";
import { findLegacyLayout } from "./sqlite/legacyLayoutSearch.js";
import { legacyFieldLayout } from "./legacyFieldLayout.js";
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
import {
  graphVersionFromPackageFingerprint,
  packageFingerprintFromContent,
  sha256Hex,
  stableJson
} from "./hash.js";
import type { PlanGraphOperationLogEntry } from "./ports.js";
import type { PlanGraphCommand } from "./commands.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";
import type { PlanPackageManifest } from "../types.js";

export async function legacyFieldEditSource(
  loaded: LoadedPlanGraphPackage,
  command: PlanGraphCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  recordedSource: string,
  recordedTarget: string,
  indexPath: string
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
    "legacy target",
    indexPath,
    null
  );
}

async function proveEndpoints(
  loaded: LoadedPlanGraphPackage,
  command: PlanGraphCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  paths: string[],
  recordedSource: string,
  recordedTarget: string,
  legacy: "legacy source" | "legacy target",
  indexPath: string,
  operationId: number | null,
  expectedSource?: string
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
  let semanticSource: PlanPackageManifest;
  let source: string;
  try {
    const restored = restoreCanvasFieldEdit(loaded.manifest, back, overrides).nextManifest;
    semanticSource = manifestAfterSerialization(restored);
    source = version(semanticSource, originalPrompts);
    if (expectedSource !== undefined && source !== expectedSource) return;
    if (!verifiedCanvasEditInverse(command, inverse, loaded, source, paths)) return;
    if (
      legacy === "legacy source" &&
      (source === recordedSource ||
        version(loaded.manifest, loaded.promptMarkdownByPath) !== recordedTarget)
    )
      return;
  } catch {
    return;
  }
  const fromSource = legacy === "legacy source";
  const base = fromSource ? semanticSource : loaded.manifest;
  const prompts = fromSource ? originalPrompts : loaded.promptMarkdownByPath;
  const digest = fromSource ? recordedSource : recordedTarget;
  const layout = legacyFieldLayout(base, prompts);
  const mask = await findLegacyLayout(
    {
      indexPath,
      workspace: loaded.workspace,
      graphVersion: loaded.graph.graphVersion,
      command,
      operationId
    },
    sha256Hex(
      stableJson([
        1,
        loaded.workspace,
        operationId,
        legacy,
        command,
        inverse,
        recordedSource,
        recordedTarget,
        version(base, prompts)
      ])
    ),
    layout,
    digest
  );
  if (mask === undefined || mask <= 0n || mask >= layout.limit) return;
  const candidate = layout.manifest(mask);
  if (version(candidate, prompts) !== digest) return;
  if (
    !fromSource &&
    version(restoreCanvasFieldEdit(candidate, back, overrides).nextManifest, originalPrompts) !==
      recordedSource
  )
    return;
  return source;
}

export async function legacyCommittedFieldSource(
  loaded: LoadedPlanGraphPackage,
  entry: Pick<
    PlanGraphOperationLogEntry,
    "id" | "command" | "inverse" | "graphVersionBefore" | "graphVersionAfter" | "sourceManifestText"
  >,
  direction: "undo" | "redo",
  indexPath: string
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
  return proveEndpoints(
    target,
    entry.command,
    entry.inverse,
    paths,
    entry.graphVersionBefore,
    entry.graphVersionAfter,
    "legacy source",
    indexPath,
    entry.id,
    direction === "redo" ? loaded.graph.graphVersion : undefined
  );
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
