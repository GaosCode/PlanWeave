import { readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { updateTaskTitle, updateBlockTitle, updateBlockPlanning } from "../desktop/graphApi.js";
import {
  createSqlitePlanGraphStore,
  emptyAffectedRefs,
  loadPlanGraphPackage
} from "../plangraph/index.js";
import { defaultPlanGraphCommandDependencies } from "../plangraph/adapters.js";
import { redoPlanGraphCommand, undoPlanGraphCommand } from "../plangraph/executeCommand.js";
import { projectGraphVersion } from "../plangraph/projectGraphTransition.js";
import { loadProjectGraph, projectGraphPath } from "../projectGraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canvasWithOrderedDependencies,
  canvasWithRedoBranch,
  originalEdges,
  runCanvasInFreshProcess
} from "./canvasDependencyHistoryTestHelpers.js";

it.each([
  ["task title", { sharedResources: [] }],
  ["block title", {}],
  ["resources", {}],
  ["resources", { sharedResources: [] }],
  ["resources", undefined]
] as const)("restores original manifest bytes for %s with old policy %j", async (kind, policy) => {
  const { canvas, root } = await canvasWithRedoBranch("canvas only");
  const data = JSON.parse(await readFile(canvas.manifestFile, "utf8"));
  if (policy !== undefined) {
    data.nodes[0].blocks[0].parallel = policy;
    await writeFile(canvas.manifestFile, `${JSON.stringify(data, null, 4)}\r\n`);
  }
  const snap = async () => ({
    bytes: await readFile(canvas.manifestFile),
    edges: (await loadPlanGraphPackage(canvas)).manifest.edges
  });
  const old = await snap();
  const store = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const db = await openDatabase(store.indexPath);
  const history = async () => ({
    undo: (await store.log.latestUndoable())?.id,
    redo: (await store.log.latestRedoable())?.id,
    rows: db.prepare("select id,undone_at from operation_log order by id").all()
  });
  try {
    const command =
      kind === "task title"
        ? ({ type: "updateTaskFields", taskId: "T-001", fields: { title: "Renamed" } } as const)
        : kind === "block title"
          ? ({
              type: "updateBlockFields",
              blockRef: "T-001#B-001",
              fields: { title: "Renamed" }
            } as const)
          : {
              type: "updateBlockFields" as const,
              blockRef: "T-001#B-001",
              fields: { sharedResources: ["resource"] }
            };
    const submit = () =>
      kind === "task title"
        ? updateTaskTitle(canvas, "T-001", "Renamed")
        : kind === "block title"
          ? updateBlockTitle(canvas, "T-001#B-001", "Renamed")
          : updateBlockPlanning(canvas, "T-001#B-001", { sharedResources: ["resource"] });
    const source = await history();
    db.exec(
      "CREATE TRIGGER refuse_append BEFORE INSERT ON operation_log BEGIN SELECT RAISE(ABORT,'append refused'); END"
    );
    try {
      await expect(submit()).rejects.toThrow("append refused");
    } finally {
      db.exec("DROP TRIGGER refuse_append");
    }
    const saved = await snap();
    expect(saved.bytes).not.toEqual(old.bytes);
    expect(saved.edges).toEqual(originalEdges);
    expect(await history()).toEqual(source);
    await expect(runCanvasInFreshProcess(root, "edit", command)).resolves.toMatchObject({
      ok: true,
      operationId: 2
    });
    const settled = await history();
    expect(settled).toEqual({ undo: 2, redo: undefined, rows: [{ id: 2, undone_at: null }] });
    await expect(runCanvasInFreshProcess(root, "edit", command)).resolves.toMatchObject({
      ok: true,
      changedPaths: []
    });
    expect(await history()).toEqual(settled);
    await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
      ok: true,
      operationId: 2
    });
    expect(await snap()).toEqual(old);
    expect(await history()).toEqual({
      undo: undefined,
      redo: 2,
      rows: [{ id: 2, undone_at: expect.any(String) }]
    });
    await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
      ok: true,
      operationId: 2
    });
    expect(await snap()).toEqual(saved);
    expect(await history()).toEqual(settled);
  } finally {
    db.close();
  }
});

it("settles a pre-upgrade title intent only when both recorded versions can be proved", async () => {
  const { canvas, root } = await canvasWithRedoBranch("canvas only");
  const data = JSON.parse(await readFile(canvas.manifestFile, "utf8"));
  data.nodes[0].blocks[0].parallel = {};
  data.nodes[1].blocks[0].parallel = { sharedResources: [] };
  await writeFile(canvas.manifestFile, `${JSON.stringify(data, null, 2)}\n`);
  const initial = await loadPlanGraphPackage(canvas);
  const canonical = `${JSON.stringify(initial.manifest, null, 2)}\n`;
  const options = { projectRoot: canvas };
  const store = await createSqlitePlanGraphStore(options);
  const db = await openDatabase(store.indexPath);
  const command = {
    type: "updateTaskFields",
    taskId: "T-001",
    fields: { title: "Recovered" }
  } as const;
  try {
    db.exec(
      "CREATE TRIGGER refuse_append BEFORE INSERT ON operation_log BEGIN SELECT RAISE(ABORT,'append refused'); END"
    );
    try {
      await expect(updateTaskTitle(canvas, "T-001", "Recovered")).rejects.toThrow("append refused");
    } finally {
      db.exec("DROP TRIGGER refuse_append");
    }
    const target = await readFile(canvas.manifestFile);
    const oldTarget = JSON.parse(target.toString());
    oldTarget.nodes[0].blocks[0].parallel = {};
    oldTarget.nodes[1].blocks[0].parallel = { sharedResources: [] };
    await writeFile(canvas.manifestFile, JSON.stringify(oldTarget));
    const legacy = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
    await writeFile(canvas.manifestFile, target);
    db.prepare(
      "UPDATE pending_project_graph_edit SET source_manifest_text=NULL,graph_version_after=?"
    ).run(legacy);
    const state = async () => ({
      bytes: await readFile(canvas.manifestFile),
      rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
      pending: db.prepare("SELECT * FROM pending_project_graph_edit").all(),
      undo: (await store.log.latestUndoable())?.id,
      redo: (await store.log.latestRedoable())?.id
    });
    const pending = await state();
    await expect(
      runCanvasInFreshProcess(root, "edit", { ...command, fields: { title: "Different" } })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
    });
    expect(await state()).toEqual(pending);
    const external = JSON.parse(target.toString());
    external.nodes[2].title = "Peer saved";
    await writeFile(canvas.manifestFile, JSON.stringify(external));
    const third = await state();
    await expect(runCanvasInFreshProcess(root, "edit", command)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
    });
    expect(await state()).toEqual(third);
    await writeFile(canvas.manifestFile, target);
    await expect(runCanvasInFreshProcess(root, "edit", command)).resolves.toMatchObject({
      ok: true,
      operationId: 2
    });
    const settled = await state();
    expect(settled).toMatchObject({
      bytes: target,
      rows: [{ id: 2, undone_at: null }],
      pending: [],
      undo: 2,
      redo: undefined
    });
    await expect(runCanvasInFreshProcess(root, "edit", command)).resolves.toMatchObject({
      ok: true,
      changedPaths: []
    });
    expect(await state()).toEqual(settled);
    await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
      ok: true,
      operationId: 2
    });
    expect(await state()).toEqual({
      ...settled,
      bytes: Buffer.from(canonical),
      undo: undefined,
      redo: 2,
      rows: [{ ...settled.rows[0], undone_at: expect.any(String) }]
    });
    await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
      ok: true,
      operationId: 2
    });
    expect(await state()).toEqual(settled);
  } finally {
    db.close();
  }
});

it.each([
  ["undo", "normal"],
  ["redo", "normal"],
  ["undo", "stage"],
  ["redo", "stage"],
  ["undo", "settlement"],
  ["redo", "settlement"],
  ["undo", "file changed after commit"],
  ["redo", "file changed after commit"]
] as const)(
  "proves the selected legacy field in mixed %s with %s settlement",
  async (direction, fault) => {
    const { canvas, root, crossId } = await canvasWithOrderedDependencies(true);
    const store = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const { manifest, workspace } = await loadProjectGraph(root);
    const projectFile = projectGraphPath(workspace);
    const projectBytes = await readFile(projectFile);
    const oldEdge = async () => {
      const from = { canvasId: "default", taskId: "T-001" },
        to = { canvasId: "default", taskId: "T-002" };
      return store.log.append({
        workspaceRef: workspace,
        graphVersionBefore: projectGraphVersion(manifest),
        graphVersionAfter: projectGraphVersion({
          ...manifest,
          crossTaskEdges: [...manifest.crossTaskEdges, { from, to, type: "depends_on" }]
        }),
        command: { type: "addCrossTaskDependency", from, to },
        inverse: { type: "removeCrossTaskDependency", from, to },
        affected: { ...emptyAffectedRefs(), packageFiles: ["project-graph.json"] }
      });
    };
    const undo = direction === "undo";
    const db = await openDatabase(store.indexPath);
    try {
      const earlier = undo ? undefined : await oldEdge();
      const data = JSON.parse(await readFile(canvas.manifestFile, "utf8"));
      data.nodes[0].blocks[0].parallel = {};
      await writeFile(canvas.manifestFile, JSON.stringify(data));
      const old = await loadPlanGraphPackage(canvas);
      const source = Buffer.from(`${JSON.stringify(old.manifest, null, 2)}\n`);
      expect(
        await updateBlockPlanning(canvas, "T-001#B-001", { sharedResources: ["one", "two"] })
      ).toMatchObject({ ok: true });
      const id = (await store.log.latestUndoable())?.id;
      if (id === undefined) throw new Error("Expected planning history");
      db.prepare("UPDATE operation_log SET source_manifest_text=NULL WHERE id=?").run(id);
      const edited = await readFile(canvas.manifestFile);
      const legacyId = earlier ?? (await oldEdge());
      if (!undo) {
        await writeFile(canvas.manifestFile, source);
        await store.log.markUndone(id);
        await store.log.markUndone(legacyId);
      }
      const state = async () => ({
        bytes: await readFile(canvas.manifestFile),
        project: await readFile(projectFile),
        edges: (await loadPlanGraphPackage(canvas)).manifest.edges,
        undo: (await store.log.latestUndoable())?.id,
        redo: (await store.log.latestRedoable())?.id,
        rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
        retired: db
          .prepare("SELECT * FROM retired_project_graph_history ORDER BY operation_id")
          .all(),
        pending: db
          .prepare("SELECT * FROM pending_project_graph_history_cleanup ORDER BY operation_id")
          .all()
      });
      const before = await state();
      const wanted = undo ? source : edited;
      const apply = () => runCanvasInFreshProcess(root, direction);
      expect(before).toMatchObject({
        undo: undo ? legacyId : crossId,
        redo: undo ? undefined : legacyId,
        edges: originalEdges,
        retired: [],
        pending: []
      });
      if (fault === "file changed after commit") {
        const repository = defaultPlanGraphCommandDependencies.repository;
        const replay = undo ? undoPlanGraphCommand : redoPlanGraphCommand;
        const external = JSON.parse(wanted.toString());
        external.nodes[1].title = "Changed before settlement";
        const third = Buffer.from(JSON.stringify(external));
        const result = await replay({
          projectRoot: canvas,
          dependencies: {
            repository: {
              ...repository,
              commit: async (options) => {
                const diagnostics = await repository.commit(options);
                if (!diagnostics.length) {
                  expect(await readFile(canvas.manifestFile)).toEqual(wanted);
                  await writeFile(canvas.manifestFile, third);
                }
                return diagnostics;
              }
            }
          }
        });
        expect(result).toMatchObject({
          ok: false,
          command: { type: "updateBlockFields" },
          diagnostics: [
            expect.objectContaining({ code: "graph_version_conflict", path: "manifest.json" })
          ]
        });
        const refused = await state();
        expect(refused).toEqual({ ...before, bytes: third, pending: refused.pending });
        expect(refused.pending.map((r) => r.operation_id)).toEqual(
          [id, legacyId].sort((a, b) => a - b)
        );
        await expect(apply()).resolves.toMatchObject({
          ok: false,
          diagnostics: [
            expect.objectContaining({ code: "graph_version_conflict", path: "manifest.json" })
          ]
        });
        expect(await state()).toEqual(refused);
        await writeFile(canvas.manifestFile, wanted);
      } else if (fault !== "normal") {
        const stage = fault === "stage";
        const event = stage
          ? "INSERT ON pending_project_graph_history_cleanup"
          : "UPDATE OF undone_at ON operation_log";
        db.exec(`CREATE TRIGGER refuse_mixed_field BEFORE ${event} WHEN NEW.${stage ? "operation_id" : "id"}=${id}
        BEGIN SELECT RAISE(ABORT,'mixed field failure'); END`);
        try {
          await expect(apply()).rejects.toThrow("mixed field failure");
        } finally {
          db.exec("DROP TRIGGER refuse_mixed_field");
        }
        const interrupted = await state();
        expect(interrupted).toEqual({
          ...before,
          bytes: stage ? before.bytes : wanted,
          pending: interrupted.pending
        });
        expect(interrupted.pending.map((r) => r.operation_id)).toEqual(
          stage ? [] : [id, legacyId].sort((a, b) => a - b)
        );
        const file = undo ? canvas.manifestFile : projectFile;
        const saved = await readFile(file);
        const external = JSON.parse(saved.toString());
        if (undo) external.nodes[1].title = "Another change";
        else external.edges = [];
        await writeFile(file, JSON.stringify(external));
        const third = await state();
        await expect(apply()).resolves.toMatchObject({ ok: false });
        expect(await state()).toEqual(third);
        await writeFile(file, saved);
      }
      await expect(apply()).resolves.toMatchObject({ ok: true, operationId: id });
      const complete = await state();
      expect(complete).toMatchObject({
        bytes: wanted,
        project: projectBytes,
        edges: originalEdges,
        undo: undo ? crossId : id,
        redo: undo ? id : undefined,
        retired: [{ operation_id: legacyId }],
        pending: []
      });
      const row = complete.rows.find((r) => r.id === id),
        original = before.rows.find((r) => r.id === id);
      expect(row).toEqual({
        ...original,
        graph_version_before: expect.any(String),
        undone_at: undo ? expect.any(String) : null
      });
      expect(row?.graph_version_before).not.toBe(original?.graph_version_before);
      expect(complete.rows.filter((r) => r.id !== id)).toEqual(
        before.rows.filter((r) => r.id !== id)
      );
      await expect(runCanvasInFreshProcess(root, undo ? "redo" : "undo")).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
      expect(await state()).toMatchObject({
        bytes: undo ? edited : source,
        project: projectBytes,
        edges: originalEdges,
        retired: complete.retired,
        pending: []
      });
    } finally {
      db.close();
    }
  },
  45000
);
