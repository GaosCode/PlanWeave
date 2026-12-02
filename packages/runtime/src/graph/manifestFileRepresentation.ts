import { manifestSchema } from "../schema/manifest.js";
import { stableJson } from "../plangraph/hash.js";
import type { PlanPackageManifest } from "../types.js";

export function manifestAfterSerialization(manifest: PlanPackageManifest): PlanPackageManifest {
  return manifestSchema.parse(JSON.parse(JSON.stringify(manifest)));
}

export function manifestFromHistory(
  manifest: PlanPackageManifest,
  sourceText: string | undefined
): PlanPackageManifest | undefined {
  const persisted = manifestAfterSerialization(manifest);
  if (sourceText === undefined) return persisted;
  let value: unknown;
  try {
    value = JSON.parse(sourceText);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) return;
  const prior = parsed.data;
  return stableJson(manifestAfterSerialization(prior)) === stableJson(persisted)
    ? prior
    : undefined;
}
