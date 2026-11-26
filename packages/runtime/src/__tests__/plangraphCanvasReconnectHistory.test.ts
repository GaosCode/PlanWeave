import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { writeJsonFile } from "../json.js";
import {
  createSqlitePlanGraphStore,
  emptyAffectedRefs,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  redoPlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import { projectGraphVersion } from "../plangraph/projectGraphTransition.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  loadProjectGraph,
  projectGraphPath,
  resolveProjectCanvasWorkspace,
  writeProjectGraph
} from "../projectGraph/index.js";
import type { ManifestEdge, ProjectWorkspace } from "../types.js";
import {
  canvasWithOrderedDependencies,
  inspectCanvasHistory,
  originalEdges
} from "./canvasDependencyHistoryTestHelpers.js";

const replacement = { from: "T-002", to: "T-003", type: "depends_on" } as const;
const first = {
  type: "reconnectTaskDependency",
  fromTaskId: "T-001",
  oldToTaskId: "T-002",
  newFromTaskId: "T-002",
  newToTaskId: "T-003"
} as const;
const last = { ...first, oldToTaskId: "T-003" } as const;

const runInFreshProcess = promisify(execFile);
const versionConflict = {
  ok: false,
  changedPaths: [],
  diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
};
const wrongVersion = `pgv-pkg-${"9".repeat(64)}`;

async function legacyReconnect(
  position: "first" | "last",
  setup?: Awaited<ReturnType<typeof canvasWithOrderedDependencies>>
) {
  const { root, canvas, crossId } = setup ?? (await canvasWithOrderedDependencies(true));
  const sourceBytes = await readFile(canvas.manifestFile);
  const source = await loadPlanGraphPackage(canvas);
  const command = position === "first" ? first : last;
  const survivingEdge: ManifestEdge = {
    from: "T-001",
    to: position === "first" ? "T-003" : "T-002",
    type: "depends_on"
  };
  const legacyEdges = [survivingEdge, replacement];
  await writeJsonFile(canvas.manifestFile, { ...source.manifest, edges: legacyEdges });
  const target = await loadPlanGraphPackage(canvas);
  const { log } = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const id = await log.append({
    workspaceRef: canvas,
    graphVersionBefore: source.graph.graphVersion,
    graphVersionAfter: target.graph.graphVersion,
    command,
    inverse: {
      type: "reconnectTaskDependency",
      fromTaskId: "T-002",
      oldToTaskId: "T-003",
      newFromTaskId: "T-001",
      newToTaskId: command.oldToTaskId
    },
    affected: { ...emptyAffectedRefs(), tasks: ["T-001", "T-002"], packageFiles: ["manifest.json"] }
  });
  const persisted = await inspectCanvasHistory(canvas, id);
  expect(persisted.edges).toEqual(legacyEdges);
  return { root, canvas, crossId, log, id, source, sourceBytes, target, persisted };
}

async function mixedReconnectHistory(
  direction: "undo" | "redo",
  shape: "historical append" | "in-place" | "incorrect target" | "no-op"
) {
  const setup = await canvasWithOrderedDependencies(true);
  const { root, canvas, crossId } = setup;
  const { workspace, manifest } = await loadProjectGraph(root);
  const projectFile = projectGraphPath(workspace);
  const { log, indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const from = { canvasId: "default", taskId: "T-001" };
  const to = { canvasId: "default", taskId: "T-002" };
  const addHistoricalEdge = async () => {
    const old = {
      ...manifest,
      crossTaskEdges: [...manifest.crossTaskEdges, { from, to, type: "depends_on" as const }]
    };
    await writeProjectGraph(workspace, old);
    return log.append({
      workspaceRef: workspace,
      graphVersionBefore: projectGraphVersion(manifest),
      graphVersionAfter: projectGraphVersion(old),
      command: { type: "addCrossTaskDependency", from, to },
      inverse: { type: "removeCrossTaskDependency", from, to },
      affected: { ...emptyAffectedRefs(), packageFiles: ["project-graph.json"] }
    });
  };
  const redoLegacyId = direction === "redo" ? await addHistoricalEdge() : undefined;
  const originalBytes = await readFile(canvas.manifestFile);
  const originalVersion = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
  const edit = async () => {
    if (shape === "no-op") {
      const command = { ...first, newFromTaskId: first.fromTaskId, newToTaskId: first.oldToTaskId };
      return log.append({
        workspaceRef: canvas,
        graphVersionBefore: originalVersion,
        graphVersionAfter: originalVersion,
        command,
        inverse: command,
        affected: emptyAffectedRefs()
      });
    }
    const result = await executePlanGraphCommand({ projectRoot: canvas, command: first });
    if (!result.ok || result.operationId === undefined) throw new Error("Expected reconnection");
    return result.operationId;
  };
  const legacy = shape === "historical append";
  const id = legacy ? (await legacyReconnect("first", setup)).id : await edit();
  const editedBytes = await readFile(canvas.manifestFile);
  const editedVersion = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
  const legacyId = redoLegacyId ?? (await addHistoricalEdge());
  if (direction === "redo") {
    await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
      ok: true,
      graphVersion: originalVersion
    });
    await log.markUndone(legacyId);
  }
  await writeProjectGraph(workspace, manifest);

  const inspect = async (projectRoot: ProjectWorkspace) => {
    const db = await openDatabase(indexPath);
    try {
      return {
        canvas: await inspectCanvasHistory(projectRoot, id),
        projectBytes: await readFile(projectFile),
        projectManifest: (await loadProjectGraph(root)).manifest,
        projectRow: db.prepare("SELECT * FROM operation_log WHERE id = ?").get(legacyId),
        operationIds: db.prepare("SELECT id FROM operation_log ORDER BY id").all(),
        pending: db
          .prepare("SELECT * FROM pending_project_graph_history_cleanup ORDER BY operation_id")
          .all(),
        retired: db
          .prepare("SELECT * FROM retired_project_graph_history ORDER BY operation_id")
          .all()
      };
    } finally {
      db.close();
    }
  };
  return {
    root,
    canvas,
    crossId,
    id,
    legacyId,
    projectFile,
    indexPath,
    inspect,
    originalBytes,
    originalVersion,
    editedBytes,
    editedVersion,
    editedEdges:
      shape === "no-op"
        ? originalEdges
        : legacy
          ? [originalEdges[1], replacement]
          : [replacement, originalEdges[1]]
  };
}

async function expectInterruptedReplay(
  canvas: ProjectWorkspace,
  replay: typeof undoPlanGraphCommand
) {
  const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const db = await openDatabase(indexPath);
  try {
    db.exec(`CREATE TRIGGER reconnect_cursor_failure BEFORE UPDATE OF undone_at ON operation_log
      BEGIN SELECT RAISE(ABORT, 'interrupted reconnect cursor'); END`);
    try {
      await expect(replay({ projectRoot: canvas })).rejects.toThrow("interrupted reconnect cursor");
    } finally {
      db.exec("DROP TRIGGER reconnect_cursor_failure");
    }
  } finally {
    db.close();
  }
}

describe("ordinary canvas dependency reconnection history", () => {
  it.each([
    ["first", first, [replacement, originalEdges[1]]],
    ["last", last, [originalEdges[0], replacement]]
  ] as const)("keeps the %s edge in place across undo and redo after process reopen", async (_position, command, expected) => {
    const { root, canvas, crossId } = await canvasWithOrderedDependencies(true);
    const originalBytes = await readFile(canvas.manifestFile);
    const originalVersion = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
    const edited = await executePlanGraphCommand({ projectRoot: canvas, command });
    if (!edited.ok || edited.operationId === undefined) throw new Error("Expected reconnection");
    const id = edited.operationId;
    const { log } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const before = await inspectCanvasHistory(canvas, id);
    expect.soft(before).toMatchObject({
      edges: expected,
      undo: id,
      redo: undefined,
      row: { id, undone_at: null }
    });
    expect(before.bytes).not.toEqual(originalBytes);
    expect(await log.latestUndoable()).toMatchObject({
      id,
      graphVersionBefore: originalVersion,
      graphVersionAfter: edited.graphVersion
    });

    await expect.soft(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
      ok: true,
      graphVersion: originalVersion
    });
    const undone = await inspectCanvasHistory(canvas, id);
    expect.soft(undone.edges).toEqual(originalEdges);
    expect.soft(undone.bytes.equals(originalBytes)).toBe(true);
    expect(undone).toMatchObject({
      undo: crossId,
      redo: id,
      row: { ...before.row, undone_at: expect.any(String) }
    });
    expect(await log.latestRedoable()).toMatchObject({ id, graphVersionBefore: originalVersion });

    const script = `
      const { redoPlanGraphCommand } = await import(${JSON.stringify(new URL("../plangraph/index.ts", import.meta.url).href)});
      const { resolveProjectCanvasWorkspace } = await import(${JSON.stringify(new URL("../projectGraph/index.ts", import.meta.url).href)});
      const projectRoot = await resolveProjectCanvasWorkspace(process.argv[1], "default");
      console.log(JSON.stringify(await redoPlanGraphCommand({ projectRoot })));
    `;
    const { stdout } = await runInFreshProcess(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script, root],
      { timeout: 10_000 }
    );
    expect.soft(JSON.parse(stdout)).toMatchObject({
      ok: true,
      graphVersion: edited.graphVersion,
      diagnostics: []
    });
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    const redone = await inspectCanvasHistory(reopened, id);
    expect.soft(redone.edges).toEqual(expected);
    expect.soft(redone.bytes.equals(before.bytes)).toBe(true);
    expect(redone).toMatchObject({
      undo: id,
      redo: undefined,
      row: { ...before.row, undone_at: null }
    });
  });

  it.each([
    "first",
    "last"
  ] as const)("replays historical append order for the %s edge", async (position) => {
    const { root, canvas, crossId, id, source, sourceBytes, target, persisted } =
      await legacyReconnect(position);
    expect(persisted).toMatchObject({ undo: id, redo: undefined, row: { id, undone_at: null } });
    const expectedUndo = {
      bytes: sourceBytes,
      edges: originalEdges,
      undo: crossId,
      redo: id,
      row: { ...persisted.row, undone_at: expect.any(String) }
    };
    if (position === "first") {
      await expectInterruptedReplay(canvas, undoPlanGraphCommand);
      expect(await inspectCanvasHistory(canvas, id)).toEqual({
        ...persisted,
        bytes: sourceBytes,
        edges: originalEdges
      });
    }
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
      ok: true,
      operationId: id,
      graphVersion: source.graph.graphVersion
    });
    const undone = await inspectCanvasHistory(reopened, id);
    expect(undone).toEqual(expectedUndo);
    if (position === "first") {
      await expectInterruptedReplay(reopened, redoPlanGraphCommand);
      expect(await inspectCanvasHistory(reopened, id)).toEqual({
        ...undone,
        bytes: persisted.bytes,
        edges: persisted.edges
      });
    }
    const reopenedAgain = await resolveProjectCanvasWorkspace(root, "default");
    await expect(redoPlanGraphCommand({ projectRoot: reopenedAgain })).resolves.toMatchObject({
      ok: true,
      operationId: id,
      graphVersion: target.graph.graphVersion
    });
    expect(await inspectCanvasHistory(reopenedAgain, id)).toEqual(persisted);
  });

  it.each([
    "an earlier misordered undo",
    "an external manifest edit"
  ])("refuses to redo append history after %s", async (scenario) => {
    const { root, canvas, id, log, source, crossId } = await legacyReconnect("first");
    const misordered = scenario === "an earlier misordered undo";
    const edges = misordered ? [originalEdges[1], originalEdges[0]] : originalEdges;
    const project = misordered
      ? source.manifest.project
      : { ...source.manifest.project, title: "Externally edited plan" };
    await writeJsonFile(canvas.manifestFile, { ...source.manifest, edges, project });
    await log.markUndone(id);
    const before = await inspectCanvasHistory(canvas, id);
    expect(before).toMatchObject({
      edges,
      undo: crossId,
      redo: id,
      row: { id, undone_at: expect.any(String) }
    });
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    for (const projectRoot of [canvas, reopened]) {
      await expect(redoPlanGraphCommand({ projectRoot })).resolves.toMatchObject(versionConflict);
      expect(await inspectCanvasHistory(projectRoot, id)).toEqual(before);
    }
  });

  it.each([
    "undo",
    "redo"
  ] as const)("refuses %s when a reconnect target cannot be proved", async (direction) => {
    const { root, canvas, crossId } = await canvasWithOrderedDependencies(true);
    const edited = await executePlanGraphCommand({ projectRoot: canvas, command: last });
    if (!edited.ok || edited.operationId === undefined) throw new Error("Expected reconnection");
    const id = edited.operationId;
    const undo = direction === "undo";
    if (!undo) {
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true
      });
    }
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    try {
      const column = undo ? "graph_version_before" : "graph_version_after";
      db.prepare(`UPDATE operation_log SET ${column} = ? WHERE id = ?`).run(wrongVersion, id);
    } finally {
      db.close();
    }
    const before = await inspectCanvasHistory(canvas, id);
    expect(before).toMatchObject({
      undo: undo ? id : crossId,
      redo: undo ? undefined : id,
      row: { id, undone_at: undo ? null : expect.any(String) }
    });
    const replay = undo ? undoPlanGraphCommand : redoPlanGraphCommand;
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    for (const projectRoot of [canvas, reopened]) {
      await expect(replay({ projectRoot })).resolves.toMatchObject(versionConflict);
      expect(await inspectCanvasHistory(projectRoot, id)).toEqual(before);
    }
  });

  it.each([
    true,
    false
  ])("verifies the target before advancing a no-op replay when it matches: %s", async (matches) => {
    const { canvas, crossId } = await canvasWithOrderedDependencies(true);
    const version = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
    const command = { ...first, newFromTaskId: first.fromTaskId, newToTaskId: first.oldToTaskId };
    const { log } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const id = await log.append({
      workspaceRef: canvas,
      graphVersionBefore: version,
      graphVersionAfter: matches ? version : wrongVersion,
      command,
      inverse: command,
      affected: emptyAffectedRefs()
    });
    await log.markUndone(id);
    const before = await inspectCanvasHistory(canvas, id);
    expect(before).toMatchObject({
      edges: originalEdges,
      undo: crossId,
      redo: id,
      row: { id, undone_at: expect.any(String) }
    });
    const redone = await redoPlanGraphCommand({ projectRoot: canvas });
    if (matches) {
      expect(redone).toMatchObject({ ok: true, graphVersion: version, changedPaths: [] });
      expect(await inspectCanvasHistory(canvas, id)).toEqual({
        ...before,
        undo: id,
        redo: undefined,
        row: { ...before.row, undone_at: null }
      });
      return;
    }
    expect(redone).toMatchObject(versionConflict);
    expect(await inspectCanvasHistory(canvas, id)).toEqual(before);
  });
});

describe("ordinary reconnection after proving retirement of a legacy project edge", () => {
  it.each([
    ["undo", "historical append"],
    ["redo", "historical append"],
    ["undo", "in-place"],
    ["redo", "in-place"],
    ["undo", "no-op"],
    ["redo", "no-op"],
    ["undo", "incorrect target"],
    ["redo", "incorrect target"]
  ] as const)("proves both manifests for %s of %s history", async (direction, shape) => {
    const {
      root,
      canvas,
      crossId,
      id,
      legacyId,
      indexPath,
      inspect,
      originalBytes,
      originalVersion,
      editedBytes,
      editedVersion,
      editedEdges
    } = await mixedReconnectHistory(direction, shape);
    const undo = direction === "undo";
    if (shape === "incorrect target") {
      const db = await openDatabase(indexPath);
      try {
        const column = undo ? "graph_version_before" : "graph_version_after";
        db.prepare(`UPDATE operation_log SET ${column} = ? WHERE id = ?`).run(wrongVersion, id);
      } finally {
        db.close();
      }
    }
    const before = await inspect(canvas);
    expect(before.canvas).toMatchObject({
      undo: undo ? legacyId : crossId,
      redo: undo ? undefined : legacyId,
      row: { id, undone_at: undo ? null : expect.any(String) }
    });
    expect(before.retired).toEqual([]);
    expect(before.projectManifest.crossTaskEdges).toEqual([]);
    const apply = undo ? undoPlanGraphCommand : redoPlanGraphCommand;
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    const result = await apply({ projectRoot: reopened });
    if (shape === "incorrect target") {
      expect.soft(result).toMatchObject(versionConflict);
      expect(await inspect(reopened)).toEqual(before);
      return;
    }
    expect.soft(result).toMatchObject({
      ok: true,
      ...(shape === "no-op" ? { changedPaths: [] } : {}),
      command: { type: "reconnectTaskDependency" },
      graphVersion: undo ? originalVersion : editedVersion
    });
    expect(await inspect(reopened)).toEqual({
      ...before,
      canvas: {
        bytes: undo ? originalBytes : editedBytes,
        edges: undo ? originalEdges : editedEdges,
        undo: undo ? crossId : id,
        redo: undo ? id : undefined,
        row: { ...before.canvas.row, undone_at: undo ? expect.any(String) : null }
      },
      retired: [{ operation_id: legacyId }]
    });
  });

  it.each([
    ["undo", "stage"],
    ["redo", "stage"],
    ["undo", "settlement"],
    ["redo", "settlement"],
    ["undo", "external canvas version"],
    ["redo", "external project version"]
  ] as const)(
    "recovers mixed %s across %s",
    async (direction, failure) => {
      const {
        root,
        canvas,
        crossId,
        id,
        legacyId,
        projectFile,
        indexPath,
        inspect,
        originalBytes,
        originalVersion,
        editedBytes,
        editedVersion,
        editedEdges
      } = await mixedReconnectHistory(direction, "in-place");
      const undo = direction === "undo";
      const targetBytes = undo ? originalBytes : editedBytes;
      const targetEdges = undo ? originalEdges : editedEdges;
      const before = await inspect(canvas);
      const apply = undo ? undoPlanGraphCommand : redoPlanGraphCommand;
      const fresh = async (action: "undo" | "redo") => {
        const script = `
        const { undoPlanGraphCommand, redoPlanGraphCommand } = await import(${JSON.stringify(new URL("../plangraph/index.ts", import.meta.url).href)});
        const { resolveProjectCanvasWorkspace } = await import(${JSON.stringify(new URL("../projectGraph/index.ts", import.meta.url).href)});
        const projectRoot = await resolveProjectCanvasWorkspace(process.argv[1], "default");
        const replay = process.argv[2] === "undo" ? undoPlanGraphCommand : redoPlanGraphCommand;
        console.log(JSON.stringify(await replay({ projectRoot })));
      `;
        const { stdout } = await runInFreshProcess(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", script, root, action],
          { timeout: 10_000 }
        );
        return JSON.parse(stdout);
      };
      expect(before.pending).toEqual([]);
      expect(before.retired).toEqual([]);
      expect(before.canvas).toMatchObject({
        undo: undo ? legacyId : crossId,
        redo: undo ? undefined : legacyId,
        row: { id, undone_at: undo ? null : expect.any(String) }
      });

      const db = await openDatabase(indexPath);
      const stage = failure === "stage";
      try {
        const event = stage
          ? "INSERT ON pending_project_graph_history_cleanup"
          : "UPDATE OF undone_at ON operation_log";
        db.exec(`CREATE TRIGGER mixed_reconnect_failure BEFORE ${event}
        WHEN NEW.${stage ? "operation_id" : "id"} = ${id}
        BEGIN SELECT RAISE(ABORT, 'interrupted mixed reconnection'); END`);
        try {
          await expect(apply({ projectRoot: canvas })).rejects.toThrow(
            "interrupted mixed reconnection"
          );
        } finally {
          db.exec("DROP TRIGGER mixed_reconnect_failure");
        }
      } finally {
        db.close();
      }

      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      const interrupted = await inspect(reopened);
      expect
        .soft(interrupted.canvas.bytes.equals(stage ? before.canvas.bytes : targetBytes))
        .toBe(true);
      expect.soft(interrupted).toMatchObject({
        ...before,
        canvas: {
          ...before.canvas,
          bytes: interrupted.canvas.bytes,
          edges: stage ? before.canvas.edges : targetEdges
        },
        pending: stage
          ? []
          : [id, legacyId]
              .sort((a, b) => a - b)
              .map((operationId) => ({ operation_id: operationId }))
      });

      if (failure.startsWith("external")) {
        const projectChanged = failure === "external project version";
        if (projectChanged) {
          const { workspace, manifest } = await loadProjectGraph(root);
          await writeProjectGraph(workspace, { ...manifest, edges: [] });
        } else {
          const { manifest } = await loadPlanGraphPackage(canvas);
          await writeJsonFile(canvas.manifestFile, {
            ...manifest,
            project: { ...manifest.project, title: "External canvas version" }
          });
        }
        const external = await inspect(reopened);
        expect(
          projectChanged
            ? external.projectBytes.equals(before.projectBytes)
            : external.canvas.bytes.equals(targetBytes)
        ).toBe(false);
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect.soft(fresh(direction)).resolves.toMatchObject(versionConflict);
          expect.soft(await inspect(reopened)).toEqual(external);
        }
        await writeFile(
          projectChanged ? projectFile : canvas.manifestFile,
          projectChanged ? before.projectBytes : targetBytes
        );
        expect(await inspect(reopened)).toEqual(interrupted);
      }

      const recovered = await fresh(direction);
      expect.soft(recovered).toMatchObject({
        ok: true,
        operationId: id,
        graphVersion: undo ? originalVersion : editedVersion
      });
      const complete = await inspect(reopened);
      expect(complete).toEqual({
        ...before,
        canvas: {
          bytes: targetBytes,
          edges: targetEdges,
          undo: undo ? crossId : id,
          redo: undo ? id : undefined,
          row: { ...before.canvas.row, undone_at: undo ? expect.any(String) : null }
        },
        retired: [{ operation_id: legacyId }]
      });

      const next = undo ? "redo" : "undo";
      await expect(fresh(next)).resolves.toMatchObject({ ok: true, operationId: id });
      const reversed = await inspect(reopened);
      expect(reversed).toEqual({
        ...complete,
        canvas: {
          ...before.canvas,
          undo: undo ? id : crossId,
          redo: undo ? undefined : id,
          row: { ...before.canvas.row, undone_at: undo ? null : expect.any(String) }
        }
      });
      if (undo) await expect(fresh("undo")).resolves.toMatchObject({ ok: true, operationId: id });
      await expect(fresh("undo")).resolves.toMatchObject({ ok: true, operationId: crossId });
      const earlier = await inspect(reopened);
      expect(earlier.canvas).toMatchObject({
        bytes: originalBytes,
        edges: originalEdges,
        undo: undefined,
        redo: crossId,
        row: { id, undone_at: expect.any(String) }
      });
      expect(earlier.projectManifest.edges).toEqual([]);
      expect(earlier.retired).toEqual(complete.retired);
      expect(earlier.pending).toEqual([]);
    },
    45_000
  );
});
