import { optionalStat } from "../../fs/optionalFile.js";
import type { ProjectWorkspace } from "../../types.js";
import { openDatabase } from "./connection.js";
import { defaultPlanGraphIndexPath } from "./indexPath.js";

export async function assertProjectGraphReplayAcknowledged(
  workspace: ProjectWorkspace
): Promise<void> {
  const indexPath = defaultPlanGraphIndexPath(workspace);
  if (!(await optionalStat(indexPath))?.isFile()) return;
  const db = await openDatabase(indexPath, { readOnly: true });
  try {
    const schema = db
      .prepare(`SELECT
      EXISTS (SELECT 1 FROM pragma_table_info('pending_project_graph_history_cleanup')
        WHERE name = 'replay_before') AS has_replay,
      EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table'
        AND name = 'completed_project_graph_history_replay') AS has_acknowledgement,
      EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table'
        AND name = 'pending_project_graph_edit') AS has_edit`)
      .get();
    const pending =
      schema?.has_replay === 1 &&
      db
        .prepare(
          `SELECT 1 FROM pending_project_graph_history_cleanup
       WHERE project_root = ? AND replay_before IS NOT NULL LIMIT 1`
        )
        .get(workspace.rootPath);
    const acknowledgement =
      schema?.has_acknowledgement === 1 &&
      db
        .prepare("SELECT 1 FROM completed_project_graph_history_replay WHERE project_root = ?")
        .get(workspace.rootPath);
    const edit =
      schema?.has_edit === 1 &&
      db
        .prepare("SELECT 1 FROM pending_project_graph_edit WHERE project_root = ?")
        .get(workspace.rootPath);
    if (edit) {
      throw Object.assign(
        new Error(
          "Project graph history has an interrupted edit. Recover it before changing the project graph or canvas storage."
        ),
        { code: "graph_version_conflict" }
      );
    }
    if (pending || acknowledgement) {
      throw Object.assign(
        new Error(
          "Project graph history has an interrupted undo or redo. Retry that history action before changing the project graph or canvas storage."
        ),
        { code: "graph_version_conflict" }
      );
    }
  } finally {
    db.close();
  }
}
