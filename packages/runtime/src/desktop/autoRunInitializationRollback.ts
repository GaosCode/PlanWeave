import { rm } from "node:fs/promises";
import type { ProjectWorkspace } from "../types.js";
import { autoRunRoot } from "./runStateStore.js";
import { discardRunSessionInitialization } from "../runSessions/repository.js";
import {
  latestAutoRunStatePointerPath,
  readLatestAutoRunStatePointer,
  writeLatestAutoRunStatePointer
} from "./runStatePointer.js";
export async function rollbackAutoRunInitialization(options: {
  workspace: ProjectWorkspace;
  runId: string;
  sessionId: string | null;
  previousPointer: Awaited<ReturnType<typeof readLatestAutoRunStatePointer>>;
  originalError: unknown;
}): Promise<never> {
  const cleanupOperations: Promise<unknown>[] = [
    rm(autoRunRoot(options.workspace, options.runId), { recursive: true, force: true }),
    options.previousPointer === null
      ? rm(latestAutoRunStatePointerPath(options.workspace), { force: true })
      : writeLatestAutoRunStatePointer(options.workspace, options.previousPointer)
  ];
  if (options.sessionId !== null) {
    cleanupOperations.push(discardRunSessionInitialization(options.workspace, options.sessionId));
  }
  const cleanupResults = await Promise.allSettled(cleanupOperations);
  const cleanupErrors = cleanupResults.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : []
  );
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      [options.originalError, ...cleanupErrors],
      `Auto Run '${options.runId}' initialization failed and cleanup did not complete.`
    );
  }
  throw options.originalError;
}
