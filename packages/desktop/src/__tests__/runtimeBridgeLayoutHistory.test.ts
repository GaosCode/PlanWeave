import { cp, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { files, gate, history, layoutGate, setup } from "./support/publicationFixture.js";

describe.each(["managed", "external"] as const)("desktop layout publication in %s", (kind) => {
  it("keeps project canvas selection independent from desktop layout history", async () => {
    const { project, bridge, runtime, root, owner, ref, workspace } = await setup(kind);
    const other = await runtime.createTaskCanvas(project.rootPath, { name: "Other" });
    await bridge.selectTaskCanvas(project.rootPath, "default", owner);
    const before = history(root);
    const layout = await runtime.getDesktopLayout(workspace);
    await bridge.selectTaskCanvas(project.rootPath, other.canvasId, owner);
    expect(await runtime.getActiveTaskCanvasId(project.rootPath)).toBe(other.canvasId);
    expect(history(root)).toHaveLength(before.length + 1);
    expect(await bridge.undoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
    expect(await runtime.getActiveTaskCanvasId(project.rootPath)).toBe("default");
    expect(await bridge.redoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
    expect(await runtime.getActiveTaskCanvasId(project.rootPath)).toBe(other.canvasId);
    expect(await runtime.getDesktopLayout(workspace)).toEqual(layout);
  });

  it("rejects an occupied destination when the layout was absent at admission", async () => {
    const { workspace, bridge, ref, root, runtime } = await setup(kind);
    const layout = await runtime.getDesktopLayout(workspace);
    await bridge.resetDesktopLayout(ref);
    const path = join(workspace.workspaceRoot, "desktop", "layout.json");
    const prior = history(root);
    layoutGate.mockImplementation(async (phase) => {
      if (phase === "before") await writeFile(path, JSON.stringify(layout), { flag: "wx" });
    });
    await expect(
      bridge.saveDesktopLayout(ref, {
        ...layout,
        nodes: layout.nodes.map((n) => ({ ...n, x: 500 }))
      })
    ).rejects.toThrow("layout changed");
    expect(await readFile(path, "utf8")).toBe(JSON.stringify(layout));
    expect(history(root)).toEqual(prior);
  });

  describe.each(["move", "reset", "undo", "redo"] as const)("layout %s", (action) => {
    it.each([
      "normal",
      "stage-home",
      "stage-return",
      "stage-replace",
      "after-home",
      "after-return",
      "after-replace",
      "rollback"
    ] as const)("settles files and the cursor at %s", async (timing) => {
      const {
        runtime,
        workspace,
        bridge,
        root,
        owner,
        ref,
        settings,
        home,
        base,
        captureDesktopInspectorHome,
        project
      } = await setup(kind);
      const layout = await runtime.getDesktopLayout(workspace);
      const move = () =>
        bridge.saveDesktopLayout(ref, {
          ...layout,
          nodes: layout.nodes.map((n) => ({ ...n, x: 800 }))
        });
      const undo = () => bridge.undoPlanGraphCommand(ref, owner);
      const redo = () => bridge.redoPlanGraphCommand(ref, owner);
      if (action === "undo" || action === "redo") await move();
      if (action === "redo") expect(await undo()).toMatchObject({ ok: true });
      const path = join(workspace.workspaceRoot, "desktop", "layout.json");
      const prior = await readFile(path);
      const before = history(root);
      const copy = join(base, "copy");
      const original = join(base, "original");
      const change = async (path: string) => {
        await settings.mergePatch({ planweaveHome: path });
        captureDesktopInspectorHome();
      };
      const replace = timing.endsWith("replace");
      if (replace) await cp(root, copy, { recursive: true });
      if (timing === "rollback") {
        const db = new DatabaseSync(join(root, "cache/plangraph.sqlite"));
        try {
          const event = action === "move" || action === "reset" ? "INSERT" : "UPDATE";
          db.exec(`CREATE TABLE layout_parent(id INTEGER PRIMARY KEY);
          CREATE TABLE layout_child(id INTEGER REFERENCES layout_parent(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER reject_layout AFTER ${event} ON operation_log BEGIN INSERT INTO layout_child(id) VALUES (1); END`);
        } finally {
          db.close();
        }
      }
      const untouched = await files(root);
      let hit = false;
      let atGate = before;
      layoutGate.mockImplementation(async (phase) => {
        const expected = timing.startsWith("stage")
          ? action === "reset"
            ? "stage"
            : "before"
          : "after";
        if (hit || phase !== expected || timing === "normal" || timing === "rollback") return;
        atGate = history(root);
        hit = true;
        if (replace) {
          await rename(root, original);
          await rename(copy, root);
        } else {
          await change(join(base, "new-home"));
          if (timing.endsWith("return")) await change(home.home);
        }
      });
      const run = () =>
        action === "move"
          ? move()
          : action === "reset"
            ? bridge.resetDesktopLayout(ref)
            : action === "undo"
              ? undo()
              : redo();
      const [response] = await Promise.allSettled([run()]);
      layoutGate.mockReset();
      if (timing.endsWith("home")) await change(home.home);
      if (replace && hit) {
        expect(await files(root)).toEqual(untouched);
        await rename(root, copy);
        await rename(original, root);
      }
      expect(hit).toBe(timing !== "normal" && timing !== "rollback");
      if (timing.startsWith("stage") || timing === "rollback") {
        if (response.status === "fulfilled") expect(response.value).toMatchObject({ ok: false });
        else expect(response.reason.message).toMatch(/replaced|owner|constraint|changed/i);
        expect(atGate).toEqual(before);
        expect(await readFile(path)).toEqual(prior);
        expect(history(root)).toEqual(before);
        return;
      }
      const reopened = await runtime.resolveTaskCanvasWorkspace(project.rootPath, "default");
      const xs = async () => (await runtime.getDesktopLayout(reopened)).nodes.map((n) => n.x);
      const positions = action === "reset" ? [] : action === "undo" ? [1] : [800];
      expect(response).toMatchObject({
        status: "fulfilled",
        value:
          action === "move" || action === "reset"
            ? { nodes: positions.map((x) => ({ x })) }
            : { ok: true }
      });
      expect(history(root)).toEqual([
        { id: 1, undone: 0 },
        { id: 2, undone: action === "undo" ? 1 : 0 }
      ]);
      if (timing.startsWith("after")) expect(atGate).toEqual(history(root));
      expect(await xs()).toEqual(positions);
      if (action === "reset")
        await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      const back = action === "undo" ? redo : undo;
      const forward = action === "undo" ? undo : redo;
      expect(await back()).toMatchObject({ ok: true });
      expect(await xs()).toEqual(action === "undo" ? [800] : [1]);
      expect(await forward()).toMatchObject({ ok: true });
      expect(await xs()).toEqual(positions);
      expect((await runtime.getGraphViewModel(reopened)).tasks.map((t) => t.title)).toEqual([
        "Initial"
      ]);
    });
  });
  it.each([
    "delete",
    "restore",
    "add",
    "dependency",
    "early-target",
    "early-replace",
    "target",
    "replace",
    "remove",
    "move"
  ] as const)("preserves concurrent layout changes for %s", async (op) => {
    const { runtime, workspace, bridge, ref, root, owner, base } = await setup(kind);
    const add = (title: string) =>
      bridge.addTaskNode(ref, {
        title,
        blockTypes: ["implementation"],
        promptMarkdown: title,
        layoutPosition: { x: 22, y: 33 }
      });
    expect(await add("Peer")).toMatchObject({ ok: true });
    if (op === "restore")
      expect(await bridge.removeTaskNode(ref, "T-INITIAL")).toMatchObject({ ok: true });
    const path = join(workspace.workspaceRoot, "desktop", "layout.json");
    const layout = await runtime.getDesktopLayout(workspace);
    const content = await files(workspace.packageDir);
    const before = history(root);
    const edited = {
      ...layout,
      nodes: layout.nodes.map((node) =>
        node.nodeId === (op.endsWith("target") ? "T-INITIAL" : "T-PEER")
          ? { ...node, x: 987 }
          : node
      )
    };
    const bytes = await readFile(path);
    let hit = false;
    const change = async () => {
      if (hit) return;
      hit = true;
      if (op.endsWith("replace")) await rename(path, join(base, "old-layout"));
      if (op === "remove") await unlink(path);
      else await writeFile(path, op === "early-replace" ? bytes : JSON.stringify(edited));
    };
    gate.mockImplementation(async (phase) => {
      if (phase === "prepared" && !op.startsWith("early")) await change();
    });
    layoutGate.mockImplementation(async (phase) => {
      if (phase === "read" && op.startsWith("early")) await change();
      if (phase === "before" && op === "move") await change();
    });
    const result = await (op === "restore"
      ? bridge.undoPlanGraphCommand(ref, owner)
      : op === "add"
        ? add("Extra")
        : op === "dependency"
          ? bridge.addDependencyEdge(ref, "T-INITIAL", "T-PEER", undefined, layout)
          : op === "move"
            ? bridge
                .saveDesktopLayout(ref, { ...layout, nodes: [] })
                .catch((error: Error) => ({ ok: false, message: error.message }))
            : bridge.removeTaskNode(ref, "T-INITIAL"));
    gate.mockReset();
    layoutGate.mockReset();
    expect(hit).toBe(true);
    if (op === "delete" || op === "restore" || op === "add") {
      expect(result).toMatchObject({ ok: true });
      const peer = async () =>
        (await runtime.getDesktopLayout(workspace)).nodes.find((n) => n.nodeId === "T-PEER")?.x;
      expect(await peer()).toBe(987);
      expect(
        await (op === "restore"
          ? bridge.redoPlanGraphCommand(ref, owner)
          : bridge.undoPlanGraphCommand(ref, owner))
      ).toMatchObject({ ok: true });
      expect(await peer()).toBe(987);
    } else {
      expect(result).toMatchObject({ ok: false });
      expect(history(root)).toEqual(before);
      expect(await files(workspace.packageDir)).toEqual(content);
      if (op === "remove") await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      else if (op === "early-replace") expect(await readFile(path)).toEqual(bytes);
      else expect(await readFile(path, "utf8")).toBe(JSON.stringify(edited));
    }
  });

  it("rejects a no-op layout response after its Home session ends", async () => {
    const {
      runtime,
      workspace,
      bridge,
      ref,
      root,
      base,
      settings,
      captureDesktopInspectorHome,
      home
    } = await setup(kind);
    const before = history(root);
    const layout = await runtime.getDesktopLayout(workspace);
    let hit = false;
    layoutGate.mockImplementation(async (phase) => {
      if (phase !== "read" || hit) return;
      hit = true;
      await settings.mergePatch({ planweaveHome: join(base, "another-home") });
      captureDesktopInspectorHome();
      await settings.mergePatch({ planweaveHome: home.home });
      captureDesktopInspectorHome();
    });
    await expect(bridge.saveDesktopLayout(ref, layout)).rejects.toThrow(/replaced|owner|changed/i);
    expect(hit).toBe(true);
    expect(history(root)).toEqual(before);
    expect(await runtime.getDesktopLayout(workspace)).toEqual(layout);
  });

  it.each([
    "delete",
    "restore",
    "add",
    "move",
    "reset",
    "unchanged"
  ] as const)("rejects or reconciles transient reads for %s", async (op) => {
    const { runtime, workspace, bridge, ref, root, owner } = await setup(kind);
    const add = (title: string) =>
      bridge.addTaskNode(ref, {
        title,
        blockTypes: ["implementation"],
        promptMarkdown: title,
        layoutPosition: { x: 22, y: 33 }
      });
    expect(await add("Peer")).toMatchObject({ ok: true });
    if (op === "restore")
      expect(await bridge.removeTaskNode(ref, "T-INITIAL")).toMatchObject({ ok: true });
    const path = join(workspace.workspaceRoot, "desktop", "layout.json");
    const bytes = await readFile(path);
    const before = history(root);
    const layout = await runtime.getDesktopLayout(workspace);
    const transient = {
      ...layout,
      nodes: layout.nodes.map((n) => (n.nodeId === "T-PEER" ? { ...n, x: 931 } : n))
    };
    let reads = 0;
    layoutGate.mockImplementation(async (phase) => {
      if (phase === "reading") {
        reads++;
        await writeFile(path, JSON.stringify(transient));
      }
      if (phase === "read") await writeFile(path, bytes);
    });
    const [result] = await Promise.allSettled([
      op === "delete"
        ? bridge.removeTaskNode(ref, "T-INITIAL")
        : op === "restore"
          ? bridge.undoPlanGraphCommand(ref, owner)
          : op === "add"
            ? add("Extra")
            : op === "reset"
              ? bridge.resetDesktopLayout(ref)
              : bridge.saveDesktopLayout(
                  ref,
                  op === "unchanged" ? transient : { ...layout, nodes: [] }
                )
    ]);
    layoutGate.mockReset();
    expect(reads).toBe(1);
    if (op === "reset" || op === "move" || op === "unchanged") {
      expect(result).toMatchObject({
        status: "rejected",
        reason: { message: expect.stringContaining("layout changed") }
      });
      expect(history(root)).toEqual(before);
      expect(await readFile(path)).toEqual(bytes);
    } else {
      expect(result).toMatchObject({ status: "fulfilled", value: { ok: true } });
      expect(
        (await runtime.getDesktopLayout(workspace)).nodes.find((n) => n.nodeId === "T-PEER")?.x
      ).toBe(22);
      expect(
        await (op === "restore"
          ? bridge.redoPlanGraphCommand(ref, owner)
          : bridge.undoPlanGraphCommand(ref, owner))
      ).toMatchObject({ ok: true });
      const positions = (nodes: typeof layout.nodes) =>
        new Map(nodes.map((node) => [node.nodeId, node]));
      expect(positions((await runtime.getDesktopLayout(workspace)).nodes)).toEqual(
        positions(layout.nodes)
      );
    }
  });
});
