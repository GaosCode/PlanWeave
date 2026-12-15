import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { PlanPackageGraphMutation } from "../graph/mutation.js";
import { manifestSchema } from "../schema/manifest.js";
import { stableJson } from "./hash.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";

export class CanvasPublicationConflict extends Error {
  constructor(
    readonly path: string,
    reason = "Package content changed before publication. Reload the canvas and retry."
  ) {
    super(reason);
  }
}

export function assertPublicationContent(
  snapshot: LoadedPlanGraphPackage,
  effects: PlanPackageGraphMutation["sideEffects"]
) {
  const { workspace, manifest, promptMarkdownByPath, promptReadFailuresByPath } = snapshot;
  const root = realpathSync(workspace.packageDir);
  const bytes = (path: string) => {
    const file = realpathSync(join(root, path));
    const rel = relative(root, file);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || !statSync(file).isFile())
      throw new CanvasPublicationConflict(path);
    return readFileSync(file);
  };
  const raw = bytes("manifest.json").toString("utf8");
  const parsed = manifestSchema.safeParse(JSON.parse(raw));
  if (!parsed.success || stableJson(parsed.data) !== stableJson(manifest))
    throw new CanvasPublicationConflict("manifest.json");
  for (const effect of effects) {
    if (effect.kind !== "writePrompt") continue;
    const entry = statSync(join(root, effect.packagePath), { throwIfNoEntry: false });
    if (
      entry &&
      !promptMarkdownByPath.has(effect.packagePath) &&
      !bytes(effect.packagePath).equals(Buffer.from(effect.markdown))
    )
      throw new CanvasPublicationConflict(effect.packagePath);
    if (entry && entry.nlink > 1)
      throw new CanvasPublicationConflict(
        effect.packagePath,
        "Cannot safely replace a hard-linked prompt. Separate the linked files before editing."
      );
  }
  for (const [path, body] of promptMarkdownByPath)
    if (!bytes(path).equals(Buffer.from(body))) throw new CanvasPublicationConflict(path);
  for (const [path, failure] of promptReadFailuresByPath) {
    if (failure.kind !== "missing" || statSync(join(root, path), { throwIfNoEntry: false }))
      throw new CanvasPublicationConflict(path);
  }
}
