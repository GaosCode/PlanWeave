import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { DesktopLayout } from "@planweave-ai/runtime";
import { files, history, layoutGate, setup } from "./support/publicationFixture.js";

const a = "T-INITIAL",
  b = "T-PEER",
  c = "T-THIRD";

function position(layout: DesktopLayout, id: string, x: number) {
  return {
    ...layout,
    nodes: layout.nodes.map((node) => (node.nodeId === id ? { ...node, x } : node))
  };
}

async function canvas(kind: "managed" | "external", automatic = false) {
  const fixture = await setup(kind);
  const { bridge, ref, workspace, owner, root, project, runtime } = fixture;
  for (const [title, x] of [
    ["Peer", 22],
    ["Third", 1100]
  ] as const) {
    expect(
      await bridge.addTaskNode(ref, {
        title,
        promptMarkdown: title,
        blockTypes: ["implementation"],
        layoutPosition: automatic && title === "Third" ? undefined : { x, y: 33 }
      })
    ).toMatchObject({ ok: true });
  }
  const path = join(workspace.workspaceRoot, "desktop", "layout.json");
  const raw = async () =>
    runtime.desktopLayoutFileSchema.parse(JSON.parse(await readFile(path, "utf8")));
  const coords = async () =>
    Object.fromEntries((await raw()).nodes.map((node) => [node.nodeId, node.x]));
  const graph = async () => (await bridge.getGraphViewModel(ref)).graphVersion;
  const undo = () => bridge.undoPlanGraphCommand(ref, owner);
  const redo = () => bridge.redoPlanGraphCommand(ref, owner);
  const reopen = () => runtime.openProject({ projectId: project.projectId });
  const state = async () => ({
    rows: history(root),
    files: await files(workspace.packageDir),
    layout: await readFile(path),
    version: await graph()
  });
  return { ...fixture, path, raw, coords, graph, undo, redo, reopen, state };
}

describe.each(["managed", "external"] as const)("layout intent on %s", (kind) => {
  it.each([
    "add",
    "remove",
    "reconnect",
    "drag",
    "drag-read",
    "add-read",
    "snapshot-drag",
    "snapshot-edge",
    "snapshot-drag-read",
    "snapshot-edge-read",
    "add-control",
    "drag-control"
  ])("protects the peer across %s", async (mode) => {
    const { bridge, ref, owner, path, raw, coords, graph, undo, redo, reopen, root } =
      await canvas(kind);
    if (mode === "remove" || mode === "reconnect")
      expect(await bridge.addDependencyEdge(ref, a, c)).toMatchObject({ ok: true });
    const source = mode.startsWith("snapshot")
      ? (await bridge.getDesktopProjectSnapshot(ref, owner)).layout
      : await bridge.getDesktopLayout(ref);
    if (!source) throw new Error("Expected a layout from the Desktop bridge");
    const version = await graph();
    const prior = await raw();
    const changed = position(prior, b, 987);
    const drag = mode.includes("drag");
    const control = mode.endsWith("control");
    const target = drag ? position(source, a, 800) : { ...source };
    let external = false;
    if (mode.endsWith("read"))
      layoutGate.mockImplementation(async (phase) => {
        if (phase === "reading" && !external) {
          external = true;
          await writeFile(path, JSON.stringify(changed));
        }
      });
    else if (!control) {
      await bridge.saveDesktopLayout(ref, {
        ...position(source, b, 987),
        updatedAt: new Date(Date.now() + 3000).toISOString()
      });
      expect((await coords())[b]).toBe(987);
      expect(await graph()).toBe(version);
    }
    const rows = history(root);
    const expected = control ? 22 : 987;
    if (drag)
      expect((await bridge.saveDesktopLayout(ref, target)).nodes).toContainEqual({
        nodeId: b,
        x: expected,
        y: 33
      });
    else
      expect(
        await (mode === "remove"
          ? bridge.removeDependencyEdge(ref, a, c, version, target)
          : mode === "reconnect"
            ? bridge.reconnectDependencyEdge(ref, a, c, c, a, version, target)
            : bridge.addDependencyEdge(ref, a, c, version, target))
      ).toMatchObject({ ok: true });
    layoutGate.mockReset();
    expect(external).toBe(mode.endsWith("read"));
    expect(history(root)).toHaveLength(rows.length + 1);
    const db = new DatabaseSync(join(root, "cache", "plangraph.sqlite"), { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT command_json,inverse_json,affected_json FROM operation_log ORDER BY id DESC LIMIT 1"
        )
        .get();
      expect(JSON.stringify(row)).not.toMatch(/layoutBase|layoutIntent|nodeIds/);
      if (!drag) expect(JSON.parse(String(row?.affected_json))).not.toHaveProperty("layoutChange");
    } finally {
      db.close();
    }
    const committed = await graph();
    expect(committed === version).toBe(drag);
    for (let i = 0; i < 2; i++) {
      await reopen();
      expect(await coords()).toEqual({ [a]: drag ? 800 : 1, [b]: expected, [c]: 1100 });
      expect(await undo()).toMatchObject({ ok: true });
      expect(await coords()).toEqual({ [a]: 1, [b]: expected, [c]: 1100 });
      expect(await graph()).toBe(version);
      await reopen();
      expect(await redo()).toMatchObject({ ok: true });
      expect(await graph()).toBe(committed);
      expect(history(root).at(-1)?.undone).toBe(0);
      expect(await coords()).toEqual({ [a]: drag ? 800 : 1, [b]: expected, [c]: 1100 });
    }
  });
});

describe.each(["managed", "external"] as const)("explicit layout ownership on %s", (kind) => {
  it.each([
    "multi",
    "subset",
    "update-from-ack",
    "missing-peer",
    "duplicate-peer",
    "returned-to-origin"
  ])("applies a scoped move across %s", async (mode) => {
    const { ref, bridge, raw, undo, redo, reopen, path, root } = await canvas(kind);
    let base = await raw();
    if (mode === "update-from-ack") {
      const saved = await bridge.saveDesktopLayout(ref, position(base, a, 151), {
        base,
        nodeIds: [a]
      });
      expect(saved.layoutBase).toEqual(await raw());
      base = saved;
    }
    const concurrent = position(await raw(), b, 987);
    if (mode === "missing-peer") concurrent.nodes = concurrent.nodes.filter((n) => n.nodeId !== b);
    if (mode === "duplicate-peer") concurrent.nodes.push({ nodeId: b, x: 989, y: 3 });
    await writeFile(path, JSON.stringify(concurrent));
    const rows = history(root);
    const target = position(
      position(position(base, a, mode === "returned-to-origin" ? 1 : 800), b, 55),
      c,
      1200
    );
    const ids = mode === "multi" ? [a, c] : [a];
    if (mode === "subset") target.nodes = target.nodes.filter((n) => n.nodeId === a);
    const saved =
      mode === "update-from-ack"
        ? await bridge.saveDesktopLayout(ref, position(base, a, 800))
        : await bridge.saveDesktopLayout(ref, target, { base, nodeIds: ids });
    const expected = concurrent.nodes.map((n) =>
      ids.includes(n.nodeId) ? target.nodes.find((t) => t.nodeId === n.nodeId) : n
    );
    expect(saved.nodes).toEqual(expected);
    expect((await raw()).nodes).toEqual(expected);
    if (mode === "returned-to-origin") {
      expect(history(root)).toEqual(rows);
      return;
    }
    await reopen();
    expect(await undo()).toMatchObject({ ok: true });
    expect((await raw()).nodes).toEqual(concurrent.nodes);
    expect(await redo()).toMatchObject({ ok: true });
    expect((await raw()).nodes).toEqual(expected);
  });

  it.each([
    "move",
    "full",
    "reset",
    "lane",
    "multi",
    "stale-unmoved-target",
    "target-deleted",
    "edge-explicit",
    "edge-inferred",
    "edge-missing",
    "wrong-project",
    "target-at-read"
  ])("rejects the whole command at %s", async (mode) => {
    const { bridge, ref, raw, path, state, graph } = await canvas(kind, mode === "edge-missing");
    const base = await raw();
    const version = await graph();
    const target = position(position(base, a, 800), c, 1200);
    const conflict = position(base, c, 987);
    if (mode === "edge-missing") {
      target.nodes.push({ nodeId: c, x: 1200, y: 33 });
      conflict.nodes.push({ nodeId: c, x: 987, y: 33 });
    }
    if (mode === "target-deleted") conflict.nodes = conflict.nodes.filter((n) => n.nodeId !== c);
    const before = await state();
    let hit = false;
    const bytes = Buffer.from(JSON.stringify(conflict));
    if (mode === "target-at-read")
      layoutGate.mockImplementation(async (phase) => {
        if (phase === "reading" && !hit) {
          hit = true;
          await writeFile(path, bytes);
        }
      });
    else await writeFile(path, bytes);
    if (mode.startsWith("edge")) {
      const result = await bridge.addDependencyEdge(
        ref,
        a,
        c,
        version,
        target,
        mode === "edge-inferred" ? { base } : { base, nodeIds: [c] }
      );
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [{ message: expect.stringMatching(/layout changed/) }]
      });
    } else {
      const act = () => {
        if (mode === "reset") return bridge.resetDesktopLayout(ref, { base });
        if (mode === "lane") return bridge.applyCanvasLaneLayout(ref, { base });
        if (mode === "full")
          return bridge.saveDesktopLayout(ref, position(base, a, 700), { base, full: true });
        if (mode === "wrong-project")
          return bridge.saveDesktopLayout(ref, target, {
            base: { ...base, projectId: "Other" },
            nodeIds: [a]
          });
        if (mode === "stale-unmoved-target")
          return bridge.saveDesktopLayout(ref, base, { base, nodeIds: [c] });
        return bridge.saveDesktopLayout(ref, target, {
          base,
          nodeIds: mode === "multi" ? [a, c] : [c]
        });
      };
      await expect(act()).rejects.toThrow(/layout changed/);
    }
    layoutGate.mockReset();
    expect(hit).toBe(mode === "target-at-read");
    expect(await state()).toEqual({ ...before, layout: bytes });
  });

  it.each([
    "default",
    "default-concurrent",
    "default-incremental",
    "explicit",
    "remove",
    "reconnect"
  ])("records only real dependencies and positions for %s", async (mode) => {
    const { ref, bridge, graph, raw, reopen, undo, redo, path } = await canvas(kind, true);
    if (mode === "remove" || mode === "reconnect")
      expect(await bridge.addDependencyEdge(ref, a, c)).toMatchObject({ ok: true });
    const base = await raw();
    const version = await graph();
    const extra = { nodeId: c, x: 520, y: 10 };
    const snapshot = {
      ...base,
      nodes: mode === "default-incremental" ? [extra] : [...base.nodes, extra]
    };
    const current = position(base, b, 987);
    if (mode === "default-concurrent") current.nodes.push({ ...extra, x: 900 });
    await writeFile(path, JSON.stringify(current));
    const intent = mode === "explicit" ? { base, nodeIds: [c] } : { base };
    expect(
      await (mode === "remove"
        ? bridge.removeDependencyEdge(ref, a, c, version, snapshot, intent)
        : mode === "reconnect"
          ? bridge.reconnectDependencyEdge(ref, a, c, c, a, version, snapshot, intent)
          : bridge.addDependencyEdge(ref, a, c, version, snapshot, intent))
    ).toMatchObject({ ok: true });
    const after = mode === "default-concurrent" ? current.nodes : [...current.nodes, extra];
    expect((await raw()).nodes).toEqual(after);
    await reopen();
    expect(await undo()).toMatchObject({ ok: true });
    expect((await raw()).nodes).toEqual(current.nodes);
    expect(await graph()).toBe(version);
    expect(await redo()).toMatchObject({ ok: true });
    expect((await raw()).nodes).toEqual(after);
  });

  it.each(["reset", "lane", "full"])("replays intentional %s across reopen", async (mode) => {
    const { bridge, ref, raw, reopen, undo, redo } = await canvas(kind);
    const base = await raw();
    const saved = await (mode === "reset"
      ? bridge.resetDesktopLayout(ref, { base })
      : mode === "lane"
        ? bridge.applyCanvasLaneLayout(ref, { base })
        : bridge.saveDesktopLayout(
            ref,
            { ...base, nodes: [{ nodeId: a, x: 800, y: 2 }] },
            { base, full: true }
          ));
    expect(saved.nodes).not.toEqual(base.nodes);
    expect((await bridge.getDesktopLayout(ref)).nodes).toEqual(saved.nodes);
    await reopen();
    expect(await undo()).toMatchObject({ ok: true });
    expect((await raw()).nodes).toEqual(base.nodes);
    expect(await redo()).toMatchObject({ ok: true });
    expect((await bridge.getDesktopLayout(ref)).nodes).toEqual(saved.nodes);
  });
});
