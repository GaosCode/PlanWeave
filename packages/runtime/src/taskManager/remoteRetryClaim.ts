import { createHash } from "node:crypto";
import type { RemoteRetryClaim } from "../schema/remoteRetry.js";
import type { RuntimeContext } from "./runtimeContext.js";

export async function assertRemoteRetryClaim(
  context: RuntimeContext,
  ref: string,
  retry: RemoteRetryClaim,
  operationId?: string
) {
  const block = context.state.blocks[ref];
  const receipt = createHash("sha256")
    .update(
      JSON.stringify([
        ref,
        operationId,
        retry.requestId,
        retry.runId,
        retry.version,
        retry.runVersion
      ])
    )
    .digest("hex");
  if (
    operationId &&
    block?.remoteOwnership?.operationId === operationId &&
    block.retryClaim === receipt
  )
    return receipt;
  const release = block?.retryRelease;
  if (!release?.attempt || release.version !== retry.version || block.status !== "ready")
    throw new Error("auto_run_retry_stale");
  const { remoteRetryRelease } = await import("../desktop/autoRunRetrySnapshot.js");
  const expected = await remoteRetryRelease(context.workspace, ref, retry);
  if (release.owner !== expected.owner || release.attempt !== expected.attempt)
    throw new Error("auto_run_retry_stale");
  return receipt;
}
