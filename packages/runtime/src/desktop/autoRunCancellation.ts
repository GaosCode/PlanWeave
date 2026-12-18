import { isDesktopRunId } from "./autoRunIdReservations.js";
import { assertAutoRunOwner } from "./autoRunIdentity.js";
import { isNonTerminalAutoRunPhase, isResourceTerminalAutoRunPhase } from "./autoRunPhasePolicy.js";
import { resolveTaskCanvasWorkspace } from "./canvasApi.js";
import { withDesktopProjectRead } from "./projectApi.js";
import { readRawPersistedAutoRunStateResult } from "./runStateRepository.js";
import { cloneAutoRunState } from "./runStateStore.js";
import type { DesktopAutoRunState } from "./types.js";
import type { DesktopAutoRunCancellation } from "./types/desktopRunInputSchemas.js";

export function cancelledAutoRunTerminal(
  runId: string,
  owner: DesktopAutoRunCancellation,
  current: DesktopAutoRunState | undefined
): Promise<DesktopAutoRunState> | null {
  const { cancelledStart, ...identity } = owner;
  if (!isDesktopRunId(runId) || !cancelledStart.runSessionId)
    throw new Error("auto_run_scope_mismatch");
  const expected = { ...cancelledStart, projectRoot: identity.rootPath, runId };
  if (current) {
    assertAutoRunOwner(expected, current);
    if (isNonTerminalAutoRunPhase(current.phase)) return null;
  }
  return withDesktopProjectRead(identity.rootPath, identity, async (project) => {
    const workspace = await resolveTaskCanvasWorkspace(project, cancelledStart.canvasId);
    const result = await readRawPersistedAutoRunStateResult(workspace, runId, {
      requireStoredIdentity: true
    });
    if (result.status === "absent") throw new Error(`Auto Run '${runId}' does not exist.`);
    if (result.status === "unreadable")
      throw new Error(result.diagnostic.message, { cause: result.cause });
    assertAutoRunOwner(expected, result.state);
    if (!isResourceTerminalAutoRunPhase(result.state.phase))
      throw new Error(`Auto Run '${runId}' has no confirmed terminal state.`);
    return cloneAutoRunState(result.state);
  });
}
