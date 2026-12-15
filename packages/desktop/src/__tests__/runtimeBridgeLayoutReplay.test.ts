import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { files, gate, history, layoutGate, setup } from "./support/publicationFixture.js";

async function withPeer(kind: "managed" | "external", positioned = true) {
  const { runtime, workspace, bridge, ref, owner, root, project } = await setup(kind);
  expect(
    await bridge.addTaskNode(ref, {
      title: "Peer",
      promptMarkdown: "Peer content",
      blockTypes: ["implementation"],
      layoutPosition: positioned ? { x: 22, y: 33 } : undefined
    })
  ).toMatchObject({ ok: true });
  const path = join(workspace.workspaceRoot, "desktop", "layout.json");
  const read = () => runtime.getDesktopLayout(workspace);
  const initial = await read();
  const position = (nodes: typeof initial.nodes, nodeId: string, x: number | null) => [
    ...nodes.filter((node) => node.nodeId !== nodeId),
    ...(x === null ? [] : [{ nodeId, x, y: nodeId === "T-INITIAL" ? 2 : 33 }])
  ];
  const edit = async (nodeId: string, x: number | null) => {
    const current = await read();
    const nodes = position(current.nodes, nodeId, x);
    await writeFile(
      path,
      JSON.stringify({ ...current, nodes, updatedAt: new Date().toISOString() })
    );
  };
  const coords = async () =>
    Object.fromEntries((await read()).nodes.map((node) => [node.nodeId, node.x]));
  const undo = () => bridge.undoPlanGraphCommand(ref, owner);
  const redo = () => bridge.redoPlanGraphCommand(ref, owner);
  const move = (x: number | null = 765) =>
    bridge.saveDesktopLayout(ref, { ...initial, nodes: position(initial.nodes, "T-INITIAL", x) });
  const remove = () => bridge.removeTaskNode(ref, "T-INITIAL");
  const reopen = () => runtime.openProject({ projectId: project.projectId });
  const reset = () => bridge.resetDesktopLayout(ref);
  const fail = async (act: typeof undo) => {
    const before = history(root);
    const bytes = await readFile(path);
    const content = await files(workspace.packageDir);
    expect(await act()).toMatchObject({
      ok: false,
      diagnostics: [{ message: expect.stringMatching(/layout/i) }]
    });
    expect(history(root)).toEqual(before);
    expect(await readFile(path)).toEqual(bytes);
    expect(await files(workspace.packageDir)).toEqual(content);
  };
  return {
    root,
    move,
    remove,
    reopen,
    edit,
    undo,
    redo,
    coords,
    reset,
    fail,
    path,
    bridge,
    ref,
    read,
    runtime,
    workspace
  };
}

describe.each(["managed", "external"] as const)("layout replay on %s", (kind) => {
  it.each([
    "mixed",
    "undo",
    "redo",
    "during-undo",
    "during-redo",
    "absent",
    "added"
  ] as const)("replays only the moved node across %s", async (mode) => {
    const { root, move, remove, reopen, edit, undo, redo, coords } = await withPeer(
      kind,
      mode !== "added"
    );
    await move();
    const forward = mode.endsWith("redo");
    const change = () => edit("T-PEER", mode === "absent" ? null : 987);
    const replay = forward ? redo : undo;
    const reverse = forward ? undo : redo;
    if (forward) expect(await undo()).toMatchObject({ ok: true });
    if (mode === "mixed") {
      gate.mockImplementation(async (phase) => {
        if (phase === "prepared") await change();
      });
      expect(await remove()).toMatchObject({ ok: true });
      gate.mockReset();
      expect(await undo()).toMatchObject({ ok: true });
    } else if (mode.startsWith("during")) {
      const rows = history(root);
      layoutGate.mockImplementation(async (phase) => {
        if (phase === "before") await change();
      });
      expect(await replay()).toMatchObject({
        ok: false,
        diagnostics: [{ code: "layout_write_failed" }]
      });
      layoutGate.mockReset();
      expect(history(root)).toEqual(rows);
    } else await change();
    await reopen();
    const expected = (x: number) => ({
      "T-INITIAL": x,
      ...(mode === "absent" ? {} : { "T-PEER": 987 })
    });
    expect(await coords()).toEqual(expected(forward ? 1 : 765));
    for (let i = 0; i < 2; i++) {
      expect(await replay()).toMatchObject({ ok: true });
      expect(await coords()).toEqual(expected(forward ? 765 : 1));
      expect(history(root)[2]).toEqual({ id: 3, undone: forward ? 0 : 1 });
      expect(await reverse()).toMatchObject({ ok: true });
      expect(await coords()).toEqual(expected(forward ? 1 : 765));
      expect(history(root)[2]).toEqual({ id: 3, undone: forward ? 1 : 0 });
    }
  });

  it.each([
    "undo",
    "redo",
    "undo-missing",
    "redo-missing",
    "undo-removed",
    "undo-reset",
    "redo-reset"
  ] as const)("rejects stale target of %s without moving history", async (mode) => {
    const { move, reopen, edit, undo, redo, reset, fail } = await withPeer(kind);
    if (mode.endsWith("reset")) await reset();
    else await move(mode === "undo-removed" ? null : 765);
    const forward = mode.startsWith("redo");
    if (forward) expect(await undo()).toMatchObject({ ok: true });
    await edit("T-INITIAL", mode.endsWith("missing") ? null : 987);
    await reopen();
    await fail(forward ? redo : undo);
  });

  it("preserves a peer edit during repeated task deletion and restoration", async () => {
    const { remove, move, undo, redo, coords, edit, reopen, root } = await withPeer(kind);
    await move();
    expect(await remove()).toMatchObject({ ok: true });
    expect(await undo()).toMatchObject({ ok: true });
    await edit("T-PEER", 987);
    await reopen();
    for (let i = 0; i < 2; i++) {
      expect(await redo()).toMatchObject({ ok: true });
      expect(await coords()).toEqual({ "T-PEER": 987 });
      expect(history(root)[3]).toEqual({ id: 4, undone: 0 });
      expect(await undo()).toMatchObject({ ok: true });
      expect(await coords()).toEqual({ "T-INITIAL": 765, "T-PEER": 987 });
      expect(history(root)[3]).toEqual({ id: 4, undone: 1 });
    }
  });

  it("retains a position not affected by reset on both passes", async () => {
    const { root, reset, edit, undo, redo, coords, reopen } = await withPeer(kind, false);
    await reset();
    await edit("T-PEER", 987);
    await reopen();
    expect(await undo()).toMatchObject({ ok: true });
    expect(await coords()).toEqual({ "T-INITIAL": 1, "T-PEER": 987 });
    expect(await redo()).toMatchObject({ ok: true });
    expect(await coords()).toEqual({ "T-PEER": 987 });
    expect(history(root)[2]).toEqual({ id: 3, undone: 0 });
  });

  it.each([
    "redo-delete",
    "undo-add",
    "undo-add-empty",
    "redo-add-empty",
    "undo-delete",
    "redo-add",
    "redo-delete-missing"
  ] as const)("protects task positions for %s and retries cleanly", async (mode) => {
    const { remove, move, edit, undo, redo, coords, reopen, fail, path } = await withPeer(
      kind,
      !mode.endsWith("-empty")
    );
    const deleting = mode.includes("delete");
    if (deleting) {
      await move();
      expect(await remove()).toMatchObject({ ok: true });
    }
    const forward = mode.startsWith("redo");
    if (forward) expect(await undo()).toMatchObject({ ok: true });
    const act = forward ? redo : undo;
    const target = deleting ? "T-INITIAL" : "T-PEER";
    const prior = await coords();
    const original = await readFile(path);
    await edit(target, mode.endsWith("missing") ? null : 987);
    await reopen();
    await fail(act);
    await writeFile(path, original);
    expect(await act()).toMatchObject({ ok: true });
    expect(await (forward ? undo() : redo())).toMatchObject({ ok: true });
    expect(await coords()).toEqual(prior);
  });
});

describe.each(["managed", "external"] as const)("compound layout replay in %s", (kind) => {
  it.each([
    "default",
    "positioned",
    "reset",
    "move",
    "remove",
    "reconnect",
    "peer",
    "target",
    "target-redo"
  ] as const)("restores the dependency and its own layout change for %s", async (mode) => {
    const {
      bridge,
      ref,
      read,
      move,
      reset,
      undo,
      redo,
      coords,
      edit,
      fail,
      reopen,
      root,
      path,
      runtime,
      workspace
    } = await withPeer(kind, mode === "positioned" || mode === "move" || mode === "reset");
    if (mode === "reset") await reset();
    if (mode === "move") await move();
    if (mode === "reconnect")
      expect(
        await bridge.addTaskNode(ref, {
          title: "Other",
          promptMarkdown: "Other",
          blockTypes: ["implementation"]
        })
      ).toMatchObject({ ok: true });
    const a = "T-INITIAL",
      b = "T-PEER";
    if (mode === "remove" || mode === "reconnect")
      expect(await bridge.addDependencyEdge(ref, a, b)).toMatchObject({ ok: true });
    const before = await read();
    const snapshot = {
      ...before,
      nodes: [a, b].map(
        (id, i) =>
          before.nodes.find((n) => n.nodeId === id) ?? { nodeId: id, x: 80 + 320 * i, y: 80 }
      )
    };
    const originalBytes =
      mode === "move" || mode === "positioned" ? await readFile(path) : undefined;
    const rows = history(root);
    const current = async () => (await runtime.getGraphViewModel(workspace)).graphVersion;
    const version = await current();
    let staged = false;
    layoutGate.mockImplementation(async (phase) => {
      if (phase === "before") staged = true;
    });
    expect(
      await (mode === "remove"
        ? bridge.removeDependencyEdge(ref, a, b, version, snapshot)
        : mode === "reconnect"
          ? bridge.reconnectDependencyEdge(ref, a, b, a, "T-OTHER", version, snapshot)
          : bridge.addDependencyEdge(ref, a, b, version, snapshot))
    ).toMatchObject({ ok: true });
    layoutGate.mockReset();
    expect(staged).toBe(!["move", "positioned"].includes(mode));
    expect(history(root)).toHaveLength(rows.length + 1);
    if (originalBytes) expect(await readFile(path)).toEqual(originalBytes);
    const connected = await current();
    expect(connected).not.toBe(version);
    if (mode === "target" || mode === "target-redo") {
      if (mode === "target-redo") expect(await undo()).toMatchObject({ ok: true });
      await edit(b, 987);
      await reopen();
      await fail(mode === "target" ? undo : redo);
      return;
    }
    if (mode === "peer") await edit(a, 987);
    for (let i = 0; i < 2; i++) {
      await reopen();
      expect(await undo()).toMatchObject({ ok: true });
      expect(await current()).toBe(version);
      expect(history(root).at(-1)?.undone).toBe(1);
      if (mode === "peer") expect(await coords()).toEqual({ [a]: 987 });
      else expect((await read()).nodes).toEqual(before.nodes);
      if (mode === "reset") await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      if (["default", "positioned", "reset", "move"].includes(mode)) {
        expect(await undo()).toMatchObject({ ok: true });
        expect(await redo()).toMatchObject({ ok: true });
      }
      expect(await redo()).toMatchObject({ ok: true });
      expect(await current()).toBe(connected);
      expect(history(root).at(-1)?.undone).toBe(0);
      if (mode === "peer") expect(await coords()).toEqual({ [a]: 987, [b]: 400 });
      else expect((await read()).nodes).toEqual(originalBytes ? before.nodes : snapshot.nodes);
    }
  });
  it.each([
    "legacy",
    "malformed",
    "during-undo"
  ] as const)("checks private layout history on %s", async (mode) => {
    const { bridge, ref, read, root, path, reopen, undo, redo, edit, coords } = await withPeer(
      kind,
      false
    );
    const layout = await read();
    const peer = { nodeId: "T-PEER", x: 400, y: 80 };
    expect(
      await bridge.addDependencyEdge(ref, "T-INITIAL", "T-PEER", undefined, {
        ...layout,
        nodes: [...layout.nodes, peer]
      })
    ).toMatchObject({ ok: true });
    const db = new DatabaseSync(join(root, "cache", "plangraph.sqlite"));
    try {
      const row = db
        .prepare("SELECT command_json,inverse_json,affected_json FROM operation_log WHERE id=3")
        .get();
      expect(JSON.parse(String(row?.affected_json))).toMatchObject({
        layoutChange: { before: [], after: [peer] }
      });
      expect(String(row?.command_json)).not.toContain("layoutChange");
      expect(String(row?.inverse_json)).not.toContain("layoutChange");
      if (mode === "legacy")
        db.prepare(
          "UPDATE operation_log SET affected_json=json_remove(affected_json,'$.layoutChange') WHERE id=3"
        ).run();
      if (mode === "malformed")
        db.prepare(
          "UPDATE operation_log SET affected_json=json_set(affected_json,'$.layoutChange',0) WHERE id=3"
        ).run();
    } finally {
      db.close();
    }
    await reopen();
    const bytes = await readFile(path);
    if (mode === "during-undo") {
      gate.mockImplementation(async (phase) => {
        if (phase === "prepared") await edit("T-INITIAL", 987);
      });
      expect(await undo()).toMatchObject({ ok: false });
      gate.mockReset();
      expect(history(root).at(-1)?.undone).toBe(0);
      expect(await coords()).toEqual({ "T-INITIAL": 987, "T-PEER": 400 });
      expect(await undo()).toMatchObject({ ok: true });
      expect(await coords()).toEqual({ "T-INITIAL": 987 });
      return;
    }
    if (mode === "malformed")
      expect(await undo()).toMatchObject({
        ok: false,
        diagnostics: [{ code: "history_command_invalid" }]
      });
    else {
      expect(await undo()).toMatchObject({ ok: true });
      expect(await readFile(path)).toEqual(bytes);
      expect(await redo()).toMatchObject({ ok: true });
    }
    expect(await readFile(path)).toEqual(bytes);
    expect(history(root).at(-1)?.undone).toBe(0);
  });
  it.each([
    "save",
    "reset"
  ] as const)("restores repeated positions as a group on %s", async (op) => {
    const { read, path, bridge, ref, reset, undo, redo, edit } = await withPeer(kind);
    const initial = await read();
    const duplicate = { ...initial, nodes: [...initial.nodes, { nodeId: "T-PEER", x: 88, y: 77 }] };
    if (op === "save") await bridge.saveDesktopLayout(ref, duplicate);
    else {
      await writeFile(path, JSON.stringify(duplicate));
      await reset();
    }
    if (op === "save") await edit("T-INITIAL", 987);
    const peer = async () =>
      (await read()).nodes.filter((n) => n.nodeId === "T-PEER").map((n) => n.x);
    expect(await undo()).toMatchObject({ ok: true });
    expect(await peer()).toEqual(op === "save" ? [22] : [22, 88]);
    expect(await redo()).toMatchObject({ ok: true });
    expect(await peer()).toEqual(op === "save" ? [22, 88] : []);
  });
  it("restores every position of a deleted task", async () => {
    const { read, path, remove, undo, redo } = await withPeer(kind);
    const initial = await read();
    const extra = { nodeId: "T-INITIAL", x: 99, y: 10 };
    await writeFile(path, JSON.stringify({ ...initial, nodes: [...initial.nodes, extra] }));
    expect(await remove()).toMatchObject({ ok: true });
    expect(await undo()).toMatchObject({ ok: true });
    expect((await read()).nodes.filter((n) => n.nodeId === "T-INITIAL")).toEqual([
      { nodeId: "T-INITIAL", x: 1, y: 2 },
      extra
    ]);
    expect(await redo()).toMatchObject({ ok: true });
    expect((await read()).nodes.map((n) => n.nodeId)).toEqual(["T-PEER"]);
  });
  it.each([
    false,
    true
  ])("restores unowned coordinates across adding a task with matching position %s", async (matching) => {
    const { workspace, runtime, bridge, owner, ref } = await setup(kind);
    const path = join(workspace.workspaceRoot, "desktop", "layout.json");
    const layout = await runtime.getDesktopLayout(workspace);
    const orphan = { nodeId: "T-PEER", x: 45, y: 70 };
    await writeFile(path, JSON.stringify({ ...layout, nodes: [...layout.nodes, orphan] }));
    expect(
      await bridge.addTaskNode(ref, {
        title: "Peer",
        promptMarkdown: "Peer",
        layoutPosition: matching ? { x: 45, y: 70 } : undefined,
        blockTypes: ["implementation"]
      })
    ).toMatchObject({ ok: true });
    expect(await bridge.undoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
    expect(JSON.parse(await readFile(path, "utf8")).nodes).toContainEqual(orphan);
    expect(await bridge.redoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
  });
});

describe.each(["managed", "external"] as const)("cross-command orphan ownership in %s", (kind) => {
  it.each([
    "add",
    "move",
    "reset",
    "move-before",
    "reset-before",
    "delete"
  ] as const)("preserves a later inverse across %s", async (mode) => {
    const { runtime, workspace, bridge, ref, owner, project, root } = await setup(kind);
    const path = join(workspace.workspaceRoot, "desktop", "layout.json");
    const orphan = { nodeId: "T-PEER", x: 45, y: 70 };
    const read = () => runtime.getDesktopLayout(workspace);
    const placeOrphan = async () => {
      const layout = await read();
      await writeFile(path, JSON.stringify({ ...layout, nodes: [...layout.nodes, orphan] }));
    };
    if (mode.endsWith("before")) await placeOrphan();
    if (mode.startsWith("move")) {
      const initial = await read();
      expect(
        await bridge.saveDesktopLayout(ref, {
          ...initial,
          nodes: [{ nodeId: "T-INITIAL", x: 765, y: 2 }]
        })
      ).toMatchObject({ nodes: [{ x: 765 }] });
    }
    if (mode.startsWith("reset"))
      expect(await bridge.resetDesktopLayout(ref)).toMatchObject({ nodes: [] });
    if (mode === "reset-before") {
      const before = history(root);
      const file = await readFile(path);
      expect(await bridge.resetDesktopLayout(ref)).toMatchObject({ nodes: [] });
      expect(await readFile(path)).toEqual(file);
      expect(history(root)).toEqual(before);
    }
    if (mode === "delete")
      expect(await bridge.removeTaskNode(ref, "T-INITIAL")).toMatchObject({ ok: true });
    if (!mode.endsWith("before")) await placeOrphan();
    const check = async () => {
      expect(JSON.parse(await readFile(path, "utf8")).nodes).toContainEqual(orphan);
      expect((await read()).nodes).not.toContainEqual(orphan);
    };
    await check();
    expect(
      await bridge.addTaskNode(ref, {
        title: "Peer",
        promptMarkdown: "Peer",
        blockTypes: ["implementation"]
      })
    ).toMatchObject({ ok: true });
    const rows = history(root);
    for (let round = 0; round < 2; round++) {
      for (const undo of [true, false]) {
        for (const row of undo ? [...rows].reverse() : rows) {
          await runtime.openProject({ projectId: project.projectId });
          expect(
            await (undo
              ? bridge.undoPlanGraphCommand(ref, owner)
              : bridge.redoPlanGraphCommand(ref, owner))
          ).toMatchObject({ ok: true });
          expect(history(root).find((item) => item.id === row.id)?.undone).toBe(undo ? 1 : 0);
          if (undo || row.id !== rows.at(-1)?.id) await check();
          else expect((await read()).nodes).not.toContainEqual(orphan);
        }
      }
    }
  });
});
