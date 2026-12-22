import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { isNodeFileNotFoundError } from "../fs/optionalFile.js";
import type { ProjectWorkspace, RuntimeState } from "../types.js";

export async function stateGeneration(path: string) {
  try {
    const file = await stat(path, { bigint: true });
    return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
  } catch (error) {
    if (isNodeFileNotFoundError(error)) return null;
    throw error;
  }
}

export function retryGeneration(
  workspace: ProjectWorkspace,
  state: RuntimeState,
  ref: string,
  stamp: string | null
) {
  const block = state.blocks[ref];
  if (block?.status !== "blocked" && block?.status !== "ready") return null;
  const version =
    block.status === "blocked" && block.blockedRecordId ? block.blockedRecordId : stamp;
  if (!version) return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        workspace.projectCreatedAt,
        workspace.packageStorageIdentity,
        workspace.resultsStorageIdentity,
        ref,
        block.status,
        version
      ])
    )
    .digest("hex");
}
