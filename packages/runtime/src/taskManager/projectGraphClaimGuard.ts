import {
  currentProjectCanvasForWorkspace,
  loadProjectCanvasRuntimeAggregation,
  projectBlockersForTask,
  projectBlockerReasonForTask,
  projectGraphDiagnosticNote,
  type ProjectCanvasRuntimeAggregationContext
} from "../projectGraph/runtimeAggregation.js";
import type { ValidationIssue } from "../types.js";
import type { RuntimeContext } from "./runtimeContext.js";

export type ProjectGraphClaimGuard = {
  blockersForTask(taskId: string): string[];
  blockerReasonForTask(taskId: string): string | null;
};

type ProjectGraphClaimAdmission = ProjectGraphClaimGuard & {
  invalidGraphReason: string | null;
};

const noProjectGraphBlockers: ProjectGraphClaimAdmission = {
  invalidGraphReason: null,
  blockersForTask: () => [],
  blockerReasonForTask: () => null
};

function issueDisplayName(issue: ValidationIssue): string {
  return projectGraphDiagnosticNote(issue);
}

export function createProjectGraphClaimGuardFromAggregation(
  context: RuntimeContext,
  aggregation: ProjectCanvasRuntimeAggregationContext
): ProjectGraphClaimAdmission {
  if (aggregation.loaded.source !== "project_graph") {
    return noProjectGraphBlockers;
  }
  if (aggregation.graph.diagnostics.errors.length > 0) {
    const reason = [
      "Project graph is invalid; no task canvas work can be claimed.",
      ...aggregation.graph.diagnostics.errors.map((error) => `- ${issueDisplayName(error)}`)
    ].join("\n");
    return {
      invalidGraphReason: reason,
      blockersForTask: () => [reason],
      blockerReasonForTask: () => reason
    };
  }
  const currentCanvas = currentProjectCanvasForWorkspace(aggregation, context.workspace);
  if (!currentCanvas) {
    return {
      invalidGraphReason: null,
      blockersForTask: () => ["Current task canvas is not listed in project-graph.json."],
      blockerReasonForTask: () => "Current task canvas is not listed in project-graph.json."
    };
  }

  return {
    invalidGraphReason: null,
    blockersForTask: (taskId: string) =>
      projectBlockersForTask(aggregation, currentCanvas.canvasId, taskId),
    blockerReasonForTask: (taskId: string) =>
      projectBlockerReasonForTask(aggregation, currentCanvas.canvasId, taskId)
  };
}

export async function createProjectGraphClaimGuard(
  context: RuntimeContext
): Promise<ProjectGraphClaimAdmission> {
  return createProjectGraphClaimGuardFromAggregation(
    context,
    await loadProjectCanvasRuntimeAggregation(context.workspace)
  );
}
