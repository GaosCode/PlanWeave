import type { DesktopAutoRunCommand } from "./types/desktopRunInputSchemas.js";
import type { DesktopAutoRunScope, DesktopAutoRunState } from "./types.js";

type AutoRunOwner = Pick<
  DesktopAutoRunState,
  "runId" | "runSessionId" | "projectRoot" | "canvasId" | "scope" | "statePath" | "eventLogPath"
>;

export function sameAutoRunScope(left: DesktopAutoRunScope, right: DesktopAutoRunScope) {
  switch (left.kind) {
    case "block":
      return right.kind === "block" && left.blockRef === right.blockRef;
    case "task":
      return right.kind === "task" && left.taskId === right.taskId;
    case "project":
      return right.kind === "project";
  }
}

export function sameAutoRunOwner(owner: AutoRunOwner, observed: AutoRunOwner) {
  return (
    observed.runId === owner.runId &&
    observed.statePath === owner.statePath &&
    observed.eventLogPath === owner.eventLogPath &&
    observed.projectRoot === owner.projectRoot &&
    observed.canvasId === owner.canvasId &&
    (observed.runSessionId ?? null) === (owner.runSessionId ?? null) &&
    sameAutoRunScope(owner.scope, observed.scope)
  );
}

export function assertAutoRunOwner(owner: AutoRunOwner, observed: AutoRunOwner) {
  if (!sameAutoRunOwner(owner, observed)) throw new Error("auto_run_scope_mismatch");
}

export function autoRunCommand(
  state: DesktopAutoRunState,
  source: "control" | "unit" = "control"
): DesktopAutoRunCommand["command"] {
  const {
    canvasId,
    scope,
    runSessionId,
    statePath,
    eventLogPath,
    phase,
    startedAt,
    updatedAt,
    stepCount
  } = state;
  return {
    source,
    canvasId,
    scope,
    runSessionId,
    statePath,
    eventLogPath,
    phase,
    startedAt,
    updatedAt,
    stepCount
  };
}
