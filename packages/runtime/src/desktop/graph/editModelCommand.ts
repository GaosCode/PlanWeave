import type { DesktopLayoutIntent } from "../types/desktopLayoutSchema.js";
import { assertWorkspaceWriteAuthority } from "../../fs/workspaceWriteAuthority.js";
import type { ProjectIdentity } from "../../projectInstance.js";
import { compileTaskGraph } from "../../graph/compileTaskGraph.js";
import { withPackageFileConsistency } from "../../package/packageFileConsistency.js";
import {
  layoutPathForWorkspace,
  desktopLayoutCommandStore,
  publicationLayoutSnapshot
} from "../layoutStore.js";
import { loadPackage, resolvePackageWorkspace } from "../../package/loadPackage.js";
import {
  executePlanGraphCommand,
  redoPlanGraphCommand,
  undoPlanGraphCommand,
  type PlanGraphCommandResult
} from "../../plangraph/index.js";
import { isProjectGraphCommand } from "../../plangraph/projectGraphTransition.js";
import type { GraphEditResult, PackageWorkspaceRef, ProjectWorkspace } from "../../types.js";
import type { DesktopLayout } from "../types.js";
import { getDesktopLayout, saveDesktopLayoutDirect } from "../layoutApi.js";
import { invalidateDesktopProjectProjection } from "./projectProjectionModel.js";

async function commandResult(
  projectRoot: PackageWorkspaceRef,
  result: PlanGraphCommandResult
): Promise<GraphEditResult> {
  const { manifest } = await loadPackage(projectRoot);
  return graphResult(result, compileTaskGraph(manifest));
}
function graphResult(
  result: PlanGraphCommandResult,
  graph: ReturnType<typeof compileTaskGraph>
): GraphEditResult {
  return {
    ok: result.ok && graph.diagnostics.errors.length === 0,
    graphVersion: result.graphVersion,
    ...(result.ok ? { committed: { graphVersion: result.graphVersion } } : {}),
    affectedTasks: result.ok ? result.affected.tasks : [],
    diagnostics: result.ok ? graph.diagnostics.errors : result.diagnostics,
    graph
  };
}

async function finishDesktopCommand(
  initiatingWorkspace: ProjectWorkspace,
  result: PlanGraphCommandResult,
  layoutSnapshot?: DesktopLayout | null
): Promise<GraphEditResult> {
  const resultWorkspace =
    result.ok && !isProjectGraphCommand(result.command) ? result.workspaceRef : initiatingWorkspace;
  invalidateDesktopProjectProjection(resultWorkspace);
  if (!result.ok) return commandResult(resultWorkspace, result);
  if (result.publishedGraph) return graphResult(result, result.publishedGraph);
  try {
    const workspace = await resolvePackageWorkspace(resultWorkspace);
    await withPackageFileConsistency(
      [workspace.packageDir, layoutPathForWorkspace(workspace)],
      async () => {
        await applyLayoutNodeSideEffects(workspace, result);
        if (layoutSnapshot) await saveDesktopLayoutDirect(workspace, layoutSnapshot);
      }
    );
    return await commandResult(resultWorkspace, result);
  } catch (error) {
    return {
      ok: false,
      graphVersion: result.graphVersion,
      committed: { graphVersion: result.graphVersion },
      affectedTasks: result.affected.tasks,
      diagnostics: [
        {
          code: "desktop_post_commit_failed",
          message: error instanceof Error ? error.message : String(error)
        }
      ]
    };
  }
}

export async function executeDesktopPlanGraphCommand(
  projectRoot: PackageWorkspaceRef,
  command: Parameters<typeof executePlanGraphCommand>[0]["command"],
  options: {
    layoutSnapshot?: DesktopLayout | null;
    layoutIntent?: DesktopLayoutIntent;
    baseTaskTitle?: string;
  } = {}
): Promise<GraphEditResult> {
  const workspace = await resolvePackageWorkspace(projectRoot);
  const publishLayout = options.layoutSnapshot && assertWorkspaceWriteAuthority();
  if (options.layoutIntent && !publishLayout)
    throw new Error("Layout intent requires a local workspace and a layout.");
  const result = await executePlanGraphCommand({
    projectRoot: workspace,
    command,
    dependencies: options.layoutSnapshot
      ? {
          layoutStore: {
            ...desktopLayoutCommandStore,
            taskLayout: publicationLayoutSnapshot(options.layoutSnapshot, options.layoutIntent)
          }
        }
      : undefined,
    baseTaskTitle: options.baseTaskTitle
  });
  return finishDesktopCommand(
    workspace,
    result,
    publishLayout ? undefined : options.layoutSnapshot
  );
}

export async function undoDesktopPlanGraphCommand(
  projectRoot: PackageWorkspaceRef,
  expectedIdentity?: ProjectIdentity
): Promise<GraphEditResult> {
  const workspace = await resolvePackageWorkspace(projectRoot);
  return finishDesktopCommand(
    workspace,
    await undoPlanGraphCommand({ projectRoot: workspace, expectedIdentity })
  );
}

export async function redoDesktopPlanGraphCommand(
  projectRoot: PackageWorkspaceRef,
  expectedIdentity?: ProjectIdentity
): Promise<GraphEditResult> {
  const workspace = await resolvePackageWorkspace(projectRoot);
  return finishDesktopCommand(
    workspace,
    await redoPlanGraphCommand({ projectRoot: workspace, expectedIdentity })
  );
}

async function applyLayoutNodeSideEffects(
  projectRoot: PackageWorkspaceRef,
  result: PlanGraphCommandResult
): Promise<void> {
  if (!result.ok) {
    return;
  }
  const command = result.command;
  if (command.type === "removeTask") {
    const layout = await getDesktopLayout(projectRoot);
    await saveDesktopLayoutDirect(projectRoot, {
      ...layout,
      nodes: layout.nodes.filter((node) => node.nodeId !== command.taskId)
    });
    return;
  }
  if (command.type !== "restoreTask" && command.type !== "addTask") {
    return;
  }
  if (!command.snapshot.layoutNode) {
    return;
  }
  const layout = await getDesktopLayout(projectRoot);
  const layoutNode = command.snapshot.layoutNode;
  await saveDesktopLayoutDirect(projectRoot, {
    ...layout,
    nodes: [...layout.nodes.filter((node) => node.nodeId !== layoutNode.nodeId), layoutNode]
  });
}
