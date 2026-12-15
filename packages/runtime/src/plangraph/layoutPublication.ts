import { resolveLayoutIntent, mergeLayoutReplay } from "../desktop/layoutPublication.js";
import type { ExecutePlanGraphCommandOptions } from "./executeCommand.js";
import type { PlanGraphLayoutStore } from "./ports.js";
import { dirname } from "node:path";
import {
  manifestNodeIds,
  defaultDesktopLayout,
  layoutForSave,
  captureDesktopLayout
} from "../desktop/layoutStore.js";
import { assertWorkspaceWriteAuthority } from "../fs/workspaceWriteAuthority.js";
import {
  desktopLayoutFileSchema,
  type DesktopLayoutIntent
} from "../desktop/types/desktopLayoutSchema.js";
import { publishWorkspaceChanges } from "../fs/workspacePublication.js";
import { compileTaskGraph } from "../graph/compileTaskGraph.js";
import { withPackageFileConsistency } from "../package/packageFileConsistency.js";
import { withImportTransactionReadAdmission } from "../package/importTransactionLock.js";
import {
  assertNoPendingImportTransactionRemoval,
  assertNoPendingImportTransactionWrite
} from "../package/importTransaction.js";
import { assertCurrentCanvasWorkspace } from "../package/assertCurrentCanvasWorkspace.js";
import { capturePackageStorageIdentity } from "../package/packageStorageIdentity.js";
import { assertPublicationContent } from "./canvasPublicationContent.js";
import { stableJson } from "./hash.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";
import type { AppliedPlanGraphCommand, PlanGraphCommand, UpdateLayoutCommand } from "./commands.js";
import { prepareCanvasHistory, type CanvasCursor } from "./sqlite/canvasPublication.js";

function replaySource(cursor: CanvasCursor) {
  const { entry, direction } = cursor;
  const source = direction === "undo" ? entry.command : entry.inverse;
  if (!Array.isArray(source)) return source;
  if (source.length !== 1) throw new Error("Invalid layout history source.");
  return source[0];
}

export function taskLayoutSource(command: PlanGraphCommand, cursor?: CanvasCursor) {
  if (!cursor) return;
  if (command.type === "addTask" || command.type === "restoreTask") return null;
  if (command.type !== "removeTask") return;
  const source = replaySource(cursor);
  if (
    (source.type !== "addTask" && source.type !== "restoreTask") ||
    source.snapshot.task.id !== command.taskId
  )
    throw new Error("Task layout history does not match the selected task.");
  return source.snapshot.layoutNode ?? null;
}

export async function prepareLayoutCommand(
  loaded: LoadedPlanGraphPackage,
  command: UpdateLayoutCommand,
  options: ExecutePlanGraphCommandOptions,
  store: PlanGraphLayoutStore,
  cursor?: CanvasCursor
) {
  const publish =
    command.layoutScope === "desktop" &&
    (options.recordOperation !== false || cursor) &&
    assertWorkspaceWriteAuthority();
  if (options.layoutIntent && (!publish || cursor))
    throw new Error("Layout intent requires a local workspace edit.");
  const publication = publish
    ? await prepareLayoutPublication(
        loaded,
        command,
        cursor,
        options.indexPath,
        options.layoutIntent
      )
    : undefined;
  const previous =
    publication?.previous ?? (await store.read(options.projectRoot, command.layoutScope));
  const inverse: UpdateLayoutCommand = {
    type: "updateLayout",
    layoutScope: command.layoutScope,
    layout: previous
  };
  const resolved = publication ? { ...command, layout: publication.requested } : command;
  return {
    command: resolved,
    publication,
    inverse,
    unchanged: stableJson(previous) === stableJson(resolved.layout)
  };
}

async function prepareLayoutPublication(
  loaded: LoadedPlanGraphPackage,
  command: UpdateLayoutCommand,
  cursor?: CanvasCursor,
  indexPath?: string,
  intent?: DesktopLayoutIntent
) {
  const { workspace, manifest } = loaded;
  const baseline = await captureDesktopLayout(workspace);
  const { path } = baseline;
  const root = dirname(workspace.projectFile);

  const input = desktopLayoutFileSchema.parse(command.layout);
  const previous = layoutForSave(workspace, baseline.layout, manifest, baseline.layout.updatedAt);
  const requested = intent
    ? resolveLayoutIntent(previous, input, intent, manifestNodeIds(manifest))
    : input;
  const visibleIds = new Set(previous.nodes.map((node) => node.nodeId));
  const unowned = baseline.layout.nodes.filter((node) => !visibleIds.has(node.nodeId));
  const resetting = stableJson(requested) === stableJson(defaultDesktopLayout(workspace.id));
  return {
    previous,
    requested,
    cleanup: resetting && baseline.exists && !unowned.length,
    current() {
      assertWorkspaceWriteAuthority();
      baseline.assertCurrent();
      return requested;
    },
    async commit(result: AppliedPlanGraphCommand, unchanged: boolean) {
      let next = requested;
      if (cursor) {
        const source = replaySource(cursor);
        if (source.type !== "updateLayout" || source.layoutScope !== "desktop")
          throw new Error("Invalid desktop layout history source.");
        const snapshot = desktopLayoutFileSchema.parse(source.layout);
        next = mergeLayoutReplay(
          previous,
          layoutForSave(workspace, snapshot, manifest, snapshot.updatedAt),
          layoutForSave(workspace, requested, manifest, requested.updatedAt)
        );
      }
      const reset = resetting && next.nodes.length === 0;
      const remove = reset && !unowned.length;
      return withPackageFileConsistency([workspace.packageDir, path], () =>
        withImportTransactionReadAdmission([root], [path], async () => {
          const admit = remove
            ? assertNoPendingImportTransactionRemoval
            : assertNoPendingImportTransactionWrite;
          await admit({ workspaceRoot: root, target: path });
          await assertCurrentCanvasWorkspace(workspace);
          const value = reset ? next : layoutForSave(workspace, next, manifest);
          const graph = compileTaskGraph(manifest);
          let transaction: Awaited<ReturnType<typeof prepareCanvasHistory>> | undefined;
          let operationId: number | undefined;
          await publishWorkspaceChanges(
            root,
            async (writers) => {
              if (remove) writers.removeFile(path);
              else await writers.writeJson(path, { ...value, nodes: [...value.nodes, ...unowned] });
            },
            async () => {
              if (!unchanged || cursor)
                transaction = await prepareCanvasHistory(
                  loaded,
                  {
                    workspaceRef: await capturePackageStorageIdentity(workspace),
                    graphVersionBefore: loaded.graph.graphVersion,
                    graphVersionAfter: loaded.graph.graphVersion,
                    command: result.command,
                    inverse: result.inverse,
                    affected: result.affected
                  },
                  cursor,
                  [],
                  indexPath
                );
              return true;
            },
            (publish) => {
              const checked = () => {
                baseline.assertCurrent();
                assertPublicationContent(loaded, []);
                publish();
              };
              if (transaction) operationId = transaction(checked);
              else checked();
            }
          );
          return { ...result, operationId, publishedGraph: graph, publishedLayout: value };
        })
      );
    }
  };
}
