import { createHash, randomUUID, type Hash } from "node:crypto";
import type { PlanPackageManifest } from "../types.js";
import { serializedPackageContent, stableJson } from "./hash.js";

export function legacyFieldLayout(
  manifest: PlanPackageManifest,
  prompts: ReadonlyMap<string, string>
) {
  const marker = { sharedResources: [randomUUID()] };
  const optional = (block: PlanPackageManifest["nodes"][number]["blocks"][number]) =>
    block.type === "implementation" && !Object.hasOwn(block, "parallel");
  let count = 0;
  const marked = {
    ...manifest,
    nodes: manifest.nodes.map((task) => ({
      ...task,
      blocks: task.blocks.map((block) => {
        if (!optional(block)) return block;
        count++;
        return { ...block, parallel: marker };
      })
    }))
  };
  const parts = serializedPackageContent(marked, prompts)
    .split(`"parallel":${stableJson(marker)},`)
    .map((value) => Buffer.from(value));
  if (parts.length !== count + 1)
    throw new Error("Cannot identify optional legacy parallel properties.");
  const limit = 1n << BigInt(count);
  const prefix: Hash[] = [createHash("sha256").update(parts[0])];
  let previous = "";
  const singleLayouts = BigInt(count);
  const end = limit + singleLayouts + 1n;
  function candidateAt(position: bigint) {
    if (position === 1n) return limit - 1n;
    if (position <= singleLayouts + 1n) return 1n << (singleLayouts + 1n - position);
    const mask = position - singleLayouts - 1n;
    const alreadyTried = mask === limit - 1n || (mask & (mask - 1n)) === 0n;
    return alreadyTried ? undefined : mask;
  }
  return {
    count,
    end,
    candidateAt,
    limit,
    manifest(mask: bigint) {
      let i = 0;
      return {
        ...manifest,
        nodes: manifest.nodes.map((task) => ({
          ...task,
          blocks: task.blocks.map((block) => {
            if (!optional(block)) return block;
            const bit = BigInt(count - 1 - i++);
            return (mask & (1n << bit)) === 0n ? block : { ...block, parallel: undefined };
          })
        }))
      };
    },
    matches(mask: bigint, digest: string) {
      const bits = mask.toString(2).padStart(count, "0");
      let i = 0;
      while (i < count && bits[i] === previous[i]) i++;
      for (; i < count; i++) {
        const hash = prefix[i].copy();
        if (bits[i] === "1") hash.update('"parallel":undefined,');
        prefix[i + 1] = hash.update(parts[i + 1]);
      }
      previous = bits;
      return `pgv-pkg-${prefix[count].copy().digest("hex")}` === digest;
    }
  };
}
