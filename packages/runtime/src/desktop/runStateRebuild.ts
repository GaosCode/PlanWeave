import { isDeepStrictEqual } from "node:util";
import { optionalStat } from "../fs/optionalFile.js";
import {
  canReadRunSessionSnapshot,
  withCurrentRunSessionReadRepair
} from "../runSessions/storageMutation.js";
import type { ProjectWorkspace } from "../types.js";
import type { DesktopAutoRunState } from "./types.js";
import { compareRunDirectoriesNewestFirst, highestRunId } from "./autoRunIdReservations.js";
import {
  listRunDirectories,
  readPersistedAutoRunStateWithDiagnostics,
  type LatestPersistedAutoRunStateResult,
  type PersistedAutoRunStateReadDiagnostic
} from "./runStatePersistence.js";
import {
  autoRunsRoot,
  compareAutoRunStatesNewestFirst,
  isRunIdNewerThan,
  readLatestAutoRunStatePointer,
  type LatestAutoRunStateDiagnosticEntry,
  type LatestAutoRunStatePointer,
  writeLatestAutoRunStatePointer
} from "./runStatePointer.js";

type LatestPersistedAutoRunStateScanResult = LatestPersistedAutoRunStateResult & {
  diagnosticEntries: LatestAutoRunStateDiagnosticEntry[];
  runIds: string[];
};

type LatestPersistedAutoRunStatePointerReadResult =
  | {
      kind: "result";
      result: LatestPersistedAutoRunStateResult;
      pointer: LatestAutoRunStatePointer;
    }
  | { kind: "selected_read_failed" }
  | { kind: "selected_filtered_out" };

type LatestReadOptions = {
  hasActiveLoop?: (runId: string) => boolean;
  matches?: (state: DesktopAutoRunState) => boolean;
};

function diagnosticsForSelectedState(
  state: DesktopAutoRunState | null,
  diagnosticEntries: LatestAutoRunStateDiagnosticEntry[]
): PersistedAutoRunStateReadDiagnostic[] {
  if (!state) {
    return diagnosticEntries.map((entry) => entry.diagnostic);
  }
  return diagnosticEntries
    .filter((entry) => isRunIdNewerThan(entry.runId, state.runId))
    .map((entry) => entry.diagnostic);
}

function latestPointerFromResult(
  result: LatestPersistedAutoRunStateScanResult
): LatestAutoRunStatePointer {
  return {
    version: 1,
    selectedRunId: result.state?.runId ?? null,
    selectedUpdatedAt: result.state?.updatedAt ?? null,
    highestRunId: highestRunId(result.runIds),
    diagnostics: result.state
      ? result.diagnosticEntries.filter((entry) =>
          isRunIdNewerThan(entry.runId, result.state?.runId ?? null)
        )
      : result.diagnosticEntries
  };
}

async function scanPersistedAutoRunStates(
  workspace: ProjectWorkspace,
  runIds: string[],
  options: LatestReadOptions
): Promise<LatestPersistedAutoRunStateScanResult> {
  const diagnosticEntries: LatestAutoRunStateDiagnosticEntry[] = [];
  const states: DesktopAutoRunState[] = [];
  for (const runId of runIds.sort(compareRunDirectoriesNewestFirst)) {
    const result = await readPersistedAutoRunStateWithDiagnostics(workspace, runId, {
      hasActiveLoop: options.hasActiveLoop?.(runId) ?? false
    });
    diagnosticEntries.push(...result.diagnostics.map((diagnostic) => ({ runId, diagnostic })));
    if (!result.state) {
      continue;
    }
    if (options.matches && !options.matches(result.state)) {
      continue;
    }
    states.push(result.state);
  }
  const state = states.sort(compareAutoRunStatesNewestFirst).at(0) ?? null;
  return {
    state,
    diagnostics: diagnosticsForSelectedState(state, diagnosticEntries),
    diagnosticEntries,
    runIds
  };
}

async function rebuildLatestPersistedAutoRunStatePointer(
  workspace: ProjectWorkspace,
  options: {
    hasActiveLoop?: (runId: string) => boolean;
  }
): Promise<LatestPersistedAutoRunStateResult> {
  const runIds = await listRunDirectories(workspace);
  const result = await scanPersistedAutoRunStates(workspace, runIds, options);
  await writeLatestAutoRunStatePointer(workspace, latestPointerFromResult(result));
  return {
    state: result.state,
    diagnostics: result.diagnostics
  };
}

async function readLatestPersistedAutoRunStateFromPointer(
  workspace: ProjectWorkspace,
  pointer: LatestAutoRunStatePointer,
  options: LatestReadOptions
): Promise<LatestPersistedAutoRunStatePointerReadResult> {
  const states: DesktopAutoRunState[] = [];
  const diagnosticEntries: LatestAutoRunStateDiagnosticEntry[] = [];
  let selectedReadFailed = false;
  let selectedFilteredOut = false;

  if (pointer.selectedRunId) {
    const selected = await readPersistedAutoRunStateWithDiagnostics(
      workspace,
      pointer.selectedRunId,
      {
        hasActiveLoop: options.hasActiveLoop?.(pointer.selectedRunId) ?? false
      }
    );
    diagnosticEntries.push(
      ...selected.diagnostics.map((diagnostic) => ({
        runId: pointer.selectedRunId as string,
        diagnostic
      }))
    );
    if (selected.state && (!options.matches || options.matches(selected.state))) {
      states.push(selected.state);
    } else if (selected.state) {
      selectedFilteredOut = true;
    } else {
      selectedReadFailed = true;
    }
  }

  for (const entry of pointer.diagnostics) {
    const result = await readPersistedAutoRunStateWithDiagnostics(workspace, entry.runId, {
      hasActiveLoop: options.hasActiveLoop?.(entry.runId) ?? false
    });
    diagnosticEntries.push(
      ...result.diagnostics.map((diagnostic) => ({ runId: entry.runId, diagnostic }))
    );
    if (result.state && (!options.matches || options.matches(result.state))) {
      states.push(result.state);
    }
  }

  if (selectedReadFailed) {
    return { kind: "selected_read_failed" };
  }

  if (selectedFilteredOut) {
    return { kind: "selected_filtered_out" };
  }

  const runIds = await listRunDirectories(workspace);
  const newRunIds = runIds.filter((runId) => isRunIdNewerThan(runId, pointer.highestRunId));
  const newRuns = await scanPersistedAutoRunStates(workspace, newRunIds, options);
  if (newRuns.state) {
    states.push(newRuns.state);
  }
  diagnosticEntries.push(...newRuns.diagnosticEntries);

  const state = states.sort(compareAutoRunStatesNewestFirst).at(0) ?? null;
  const result: LatestPersistedAutoRunStateScanResult = {
    state,
    diagnostics: diagnosticsForSelectedState(state, diagnosticEntries),
    diagnosticEntries,
    runIds
  };
  return {
    kind: "result",
    pointer: latestPointerFromResult(result),
    result: {
      state: result.state,
      diagnostics: result.diagnostics
    }
  };
}

async function readStableLatestState(
  workspace: ProjectWorkspace,
  options: LatestReadOptions
): Promise<LatestPersistedAutoRunStateResult | null> {
  if (!(await canReadRunSessionSnapshot(workspace))) return null;
  const pointer = await readLatestAutoRunStatePointer(workspace);
  if (!pointer) {
    if (await optionalStat(autoRunsRoot(workspace))) return null;
    if (!(await canReadRunSessionSnapshot(workspace))) return null;
    return { state: null, diagnostics: [] };
  }
  const read = await readLatestPersistedAutoRunStateFromPointer(workspace, pointer, options);
  if (read.kind === "selected_read_failed") return null;
  if (read.kind === "result" && !options.matches && !isDeepStrictEqual(pointer, read.pointer))
    return null;
  const result =
    read.kind === "result" ? read.result : await readFilteredLatestState(workspace, options);
  if (!isDeepStrictEqual(pointer, await readLatestAutoRunStatePointer(workspace))) return null;
  if (!(await canReadRunSessionSnapshot(workspace))) return null;
  return result;
}

async function readFilteredLatestState(
  workspace: ProjectWorkspace,
  options: LatestReadOptions
): Promise<LatestPersistedAutoRunStateResult> {
  const { state, diagnostics } = await scanPersistedAutoRunStates(
    workspace,
    await listRunDirectories(workspace),
    options
  );
  return { state, diagnostics };
}

async function readAndRepairLatestPersistedAutoRunState(
  workspace: ProjectWorkspace,
  options: LatestReadOptions
): Promise<LatestPersistedAutoRunStateResult> {
  const pointer = await readLatestAutoRunStatePointer(workspace);
  if (pointer) {
    const result = await readLatestPersistedAutoRunStateFromPointer(workspace, pointer, options);
    if (result.kind === "result") {
      if (!options.matches && !isDeepStrictEqual(pointer, result.pointer)) {
        await writeLatestAutoRunStatePointer(workspace, result.pointer);
      }
      return result.result;
    }
    if (result.kind === "selected_filtered_out") {
      return readFilteredLatestState(workspace, options);
    }
  }
  const rebuilt = await rebuildLatestPersistedAutoRunStatePointer(workspace, {
    hasActiveLoop: options.hasActiveLoop
  });
  if (options.matches && rebuilt.state && !options.matches(rebuilt.state)) {
    return readFilteredLatestState(workspace, options);
  }
  return rebuilt;
}

export async function readLatestPersistedAutoRunState(
  workspace: ProjectWorkspace,
  options: LatestReadOptions = {}
): Promise<LatestPersistedAutoRunStateResult> {
  const stable = await readStableLatestState(workspace, options);
  if (stable) return stable;
  return withCurrentRunSessionReadRepair(
    workspace,
    () => readAndRepairLatestPersistedAutoRunState(workspace, options),
    async (conflict) => {
      const result = await scanPersistedAutoRunStates(
        workspace,
        await listRunDirectories(workspace),
        options
      );
      return {
        state: result.state,
        diagnostics: [
          ...result.diagnostics,
          {
            code: "auto_run_pointer_repair_deferred",
            message: `Auto Run pointer repair deferred: ${conflict.message}`
          }
        ]
      };
    }
  );
}
