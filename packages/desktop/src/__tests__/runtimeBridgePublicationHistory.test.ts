import { emptyWorkspace, files, gate, history, setup } from "./support/publicationFixture.js";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, link, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

describe.each(["managed", "external"] as const)("authorized creation in %s", (kind) => {
  it.each([
    "task",
    "block",
    "explicit-executor"
  ] as const)("publishes and replays %s", async (mode) => {
    const { bridge, runtime, workspace, ref, owner, root } =
      mode === "task" ? await emptyWorkspace(kind) : await setup(kind);
    const initial = await runtime.getGraphViewModel(workspace);
    const created =
      mode === "task"
        ? await bridge.addTaskNode(ref, {
            title: "Initial",
            promptMarkdown: "Initial body",
            blockTypes: ["implementation"],
            layoutPosition: { x: 1, y: 2 }
          })
        : await bridge.addBlock(ref, {
            taskId: "T-INITIAL",
            type: "implementation",
            title: "Extra",
            promptMarkdown: "Second body",
            ...(mode === "explicit-executor" ? { executor: "manual" } : {})
          });
    const current = await runtime.getGraphViewModel(workspace);
    expect(created).toMatchObject({ ok: true, graphVersion: current.graphVersion });
    expect(current.graphVersion).not.toBe(initial.graphVersion);
    const published = await files(workspace.packageDir);
    expect(await bridge.undoPlanGraphCommand(ref, owner)).toMatchObject({
      ok: true,
      graphVersion: initial.graphVersion
    });
    expect(history(root).at(-1)).toMatchObject({ undone: 1 });
    expect(await bridge.redoPlanGraphCommand(ref, owner)).toMatchObject({
      ok: true,
      graphVersion: current.graphVersion
    });
    expect(history(root).at(-1)).toMatchObject({ undone: 0 });
    expect(await files(workspace.packageDir)).toEqual(published);
  });

  it("keeps a shared prompt when removing and restoring its other owner", async () => {
    const { bridge, runtime, workspace, ref, owner } = await setup(kind);
    expect(
      await runtime.addTaskNode(workspace, {
        title: "Peer",
        promptMarkdown: "Other",
        blockTypes: ["implementation"]
      })
    ).toMatchObject({ ok: true });
    const manifest = JSON.parse(await readFile(workspace.manifestFile, "utf8"));
    manifest.nodes[1].prompt = manifest.nodes[0].prompt;
    await writeFile(workspace.manifestFile, JSON.stringify(manifest));
    const file = join(workspace.packageDir, manifest.nodes[0].prompt);
    const prior = await stat(file);
    expect(await bridge.removeTaskNode(ref, "T-INITIAL")).toMatchObject({ ok: true });
    expect(await bridge.undoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
    expect((await stat(file)).ino).toBe(prior.ino);
    expect(await readFile(file, "utf8")).toBe("First body");
  });

  it("restores a task over matching prompt content", async () => {
    const { bridge, workspace, ref, owner } = await setup(kind);
    const file = join(workspace.packageDir, "nodes/T-INITIAL/prompt.md");
    const body = await readFile(file);
    expect(await bridge.removeTaskNode(ref, "T-INITIAL")).toMatchObject({ ok: true });
    await writeFile(file, body, { flag: "wx" });
    expect(await bridge.undoPlanGraphCommand(ref, owner)).toMatchObject({ ok: true });
    expect(await readFile(file)).toEqual(body);
  });

  it.each([
    "new",
    "restore",
    "existing-restore"
  ] as const)("protects an untracked prompt during %s", async (mode) => {
    const { bridge, workspace, ref, owner, root } =
      mode === "new" ? await emptyWorkspace(kind) : await setup(kind);
    if (mode !== "new")
      expect(await bridge.removeTaskNode(ref, "T-INITIAL")).toMatchObject({ ok: true });
    const before = await readFile(workspace.manifestFile);
    const dir = join(workspace.packageDir, "nodes/T-INITIAL");
    const file = join(dir, "prompt.md");
    const external = async () => {
      await mkdir(dir, { recursive: true });
      await writeFile(file, "External instructions", { flag: "wx" });
    };
    if (mode === "existing-restore") await external();
    else
      gate.mockImplementation(async (phase) => {
        if (phase === "prepared") await external();
      });
    const result =
      mode === "new"
        ? await bridge.addTaskNode(ref, {
            title: "Initial",
            promptMarkdown: "Initial body",
            blockTypes: ["implementation"],
            executor: "manual"
          })
        : await bridge.undoPlanGraphCommand(ref, owner);
    expect(await readFile(file, "utf8")).toBe("External instructions");
    expect(result).toMatchObject({ ok: false, diagnostics: [{ code: "graph_version_conflict" }] });
    expect(await readFile(workspace.manifestFile)).toEqual(before);
    expect(history(root)).toEqual(
      mode === "new"
        ? []
        : [
            { id: 1, undone: 0 },
            { id: 2, undone: 0 }
          ]
    );
  });
});

describe.each(["managed", "external"] as const)("workspace history publication for %s", (kind) => {
  describe.each(["delete", "undo-add", "title", "prompt"] as const)("%s", (op) => {
    it.each([
      "normal",
      "prepared-home",
      "prepared-return",
      "prepared-replace",
      "published-home",
      "published-return",
      "published-replace",
      "sqlite-failure",
      "commit-failure"
    ])("settles at %s", async (timing) => {
      const {
        bridge,
        runtime,
        base,
        settings,
        home,
        captureDesktopInspectorHome,
        project,
        workspace,
        owner,
        root,
        ref
      } = await setup(kind);
      const graph = await runtime.getGraphViewModel(workspace);
      const task = graph.tasks[0];
      const taskPath = join(workspace.packageDir, "nodes", task.taskId, "prompt.md");
      const bodyPaths = (await readdir(workspace.packageDir, { recursive: true })).filter((p) =>
        p.endsWith(".md")
      );
      expect(bodyPaths).toHaveLength(2);
      const bodies = () =>
        Promise.all(bodyPaths.map((path) => readFile(join(workspace.packageDir, path), "utf8")));
      const prior = await bodies();
      const undo = () => bridge.undoPlanGraphCommand(ref, owner);
      const redo = () => bridge.redoPlanGraphCommand(ref, owner);
      const copy = join(base, "copy");
      const original = join(base, "original");
      if (timing.endsWith("replace")) await cp(root, copy, { recursive: true });
      if (timing.endsWith("failure")) {
        const db = new DatabaseSync(join(root, "cache", "plangraph.sqlite"));
        try {
          const event = op === "undo-add" ? "UPDATE" : "INSERT";
          if (timing === "commit-failure") {
            db.exec(`CREATE TABLE test_parent (id INTEGER PRIMARY KEY);
          CREATE TABLE test_child(id INTEGER REFERENCES test_parent(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER reject_commit AFTER ${event} ON operation_log BEGIN INSERT INTO test_child(id) VALUES(1); END`);
          } else
            db.exec(
              `CREATE TRIGGER reject_history BEFORE ${op === "undo-add" ? "UPDATE" : "INSERT"} ON operation_log BEGIN SELECT RAISE(ABORT,'history unavailable'); END`
            );
        } finally {
          db.close();
        }
      }
      const before = await files(root);
      let interrupted = false;
      const displaced: Record<string, string> = {};
      let current = history(root);
      const change = async (path: string) => {
        await settings.mergePatch({ planweaveHome: path });
        captureDesktopInspectorHome();
      };
      gate.mockImplementation(async (phase) => {
        if (interrupted || !timing.startsWith(phase)) return;
        current = history(root);
        if (timing.endsWith("replace")) {
          if (phase === "prepared") {
            for (const [file, hash] of Object.entries(await files(root))) {
              if (file in before) continue;
              expect(file).toMatch(
                /^\/canvases\/default\/\.planweave\.lock\/lease-v2-[^/]+\/holder\.json$/
              );
              expect(JSON.parse(await readFile(join(root, file), "utf8")).pid).toBe(process.pid);
              displaced[file] = hash;
            }
          }
          await rename(root, original);
          await rename(copy, root);
        } else {
          await change(join(base, "second"));
          if (timing.endsWith("return")) await change(home.home);
        }
        interrupted = true;
      });
      const run = () =>
        op === "undo-add"
          ? undo()
          : op === "delete"
            ? bridge.removeTaskNode(ref, task.taskId)
            : op === "title"
              ? bridge.updateTaskTitle(ref, task.taskId, "Revised", { baseTitle: task.title })
              : bridge.updateTaskPrompt(ref, task.taskId, "Revised body", {
                  baseGraphVersion: graph.graphVersion,
                  basePromptHash: task.promptHash
                });
      const [response] = await Promise.allSettled([run()]);
      gate.mockReset();
      if (timing.endsWith("home")) await change(home.home);
      if (timing.endsWith("replace")) {
        expect(await files(root)).toEqual(before);
        await rename(root, copy);
        await rename(original, root);
      }
      const published = timing.startsWith("published");
      const committed = published || timing === "normal";
      if (timing !== "normal" && !timing.endsWith("failure")) expect(interrupted).toBe(true);
      const expected =
        op === "undo-add"
          ? [{ id: 1, undone: 1 }]
          : [
              { id: 1, undone: 0 },
              { id: 2, undone: 0 }
            ];
      if (published) expect.soft(current).toEqual(expected);
      if (committed) {
        expect.soft(response).toMatchObject({
          status: "fulfilled",
          value: { ok: true, committed: { graphVersion: expect.any(String) } }
        });
        expect.soft(history(root)).toEqual(expected);
      } else {
        expect(response).toMatchObject({
          status: "rejected",
          reason: {
            message: expect.stringMatching(
              timing === "commit-failure"
                ? /FOREIGN KEY constraint failed/
                : timing === "sqlite-failure"
                  ? /history unavailable/
                  : /removed, or replaced/
            )
          }
        });
        expect(history(root)).toEqual([{ id: 1, undone: 0 }]);
        expect(await files(root)).toEqual({ ...before, ...displaced });
      }
      await runtime.openProject({ projectId: project.projectId });
      const inspect = async (applied: boolean) => {
        const deleted = applied && (op === "delete" || op === "undo-add");
        const snapshot = await runtime.getDesktopProjectSnapshot(ref, owner);
        if (!snapshot.graph) throw new Error("Missing graph after reopening project.");
        expect(snapshot.graph.tasks.map((t) => t.title)).toEqual(
          deleted ? [] : [applied && op === "title" ? "Revised" : "Initial"]
        );
        expect((await runtime.getDesktopLayout(workspace)).nodes).toHaveLength(deleted ? 0 : 1);
        if (deleted) {
          for (const path of bodyPaths)
            await expect(readFile(join(workspace.packageDir, path))).rejects.toMatchObject({
              code: "ENOENT"
            });
        } else if (applied && op === "prompt")
          expect(await readFile(taskPath, "utf8")).toBe("Revised body");
        else expect(await bodies()).toEqual(prior);
      };
      await inspect(committed);
      if (!committed) return;
      for (let i = 0; i < 2; i++) {
        expect(await (op === "undo-add" ? redo() : undo())).toMatchObject({ ok: true });
        await inspect(false);
        expect(await (op === "undo-add" ? undo() : redo())).toMatchObject({ ok: true });
        await inspect(true);
        expect(history(root)).toEqual(expected);
      }
    });
  });
});

describe.each(["managed", "external"] as const)("canvas publication checks in %s", (kind) => {
  it.each([
    "hardlink",
    "other-prompt",
    "same-prompt",
    "manifest",
    "delete-target",
    "delete-unrelated"
  ] as const)("refuses a stale or ambiguous write at %s", async (point) => {
    const { bridge, runtime, base, workspace, root, ref } = await setup(kind);
    await runtime.addTaskNode(workspace, {
      title: "Peer",
      promptMarkdown: "Other body",
      blockTypes: ["implementation"]
    });
    const { nodes } = JSON.parse(await readFile(workspace.manifestFile, "utf8"));
    const file = join(workspace.packageDir, nodes[0].prompt);
    const alias = join(workspace.packageDir, nodes[0].blocks[0].prompt);
    const other = join(workspace.packageDir, nodes[1].prompt);
    if (point === "hardlink") {
      await rename(alias, join(base, "saved-block"));
      await link(file, alias);
    }
    const graph = await runtime.getGraphViewModel(workspace);
    const task = graph.tasks[0];
    const peer =
      point === "same-prompt" || point === "delete-target"
        ? file
        : point === "manifest"
          ? workspace.manifestFile
          : other;
    const before = await files(root);
    const external =
      point === "manifest"
        ? JSON.stringify({
            ...JSON.parse(await readFile(peer, "utf8")),
            nodes: nodes.map((node: { title: string }) => ({
              ...node,
              title: "Updated from outside"
            }))
          })
        : "External content";
    let hit = false;
    gate.mockImplementation(async (phase) => {
      if (phase !== "prepared" || point === "hardlink" || hit) return;
      await writeFile(peer, external);
      hit = true;
    });
    const result = point.startsWith("delete")
      ? await bridge.removeTaskNode(ref, task.taskId)
      : await bridge.updateTaskPrompt(ref, task.taskId, "New instructions", {
          baseGraphVersion: graph.graphVersion,
          basePromptHash: task.promptHash
        });
    expect(result).toMatchObject({ ok: false, diagnostics: [{ code: "graph_version_conflict" }] });
    expect(result.committed).toBeUndefined();
    if (point === "hardlink") expect((await stat(alias)).ino).toBe((await stat(file)).ino);
    else {
      expect(hit).toBe(true);
      expect(await readFile(peer, "utf8")).toBe(external);
      before[peer.slice(root.length)] = createHash("sha256").update(external).digest("hex");
    }
    expect(await files(root)).toEqual(before);
  });

  it.each([
    "add",
    "remove",
    "reconnect"
  ] as const)("commits a dependency and layout before leaving Home on %s", async (mode) => {
    const {
      bridge,
      runtime,
      workspace,
      root,
      ref,
      owner,
      settings,
      home,
      captureDesktopInspectorHome,
      base
    } = await setup(kind);
    for (const title of ["Peer", "Alternative"])
      await runtime.addTaskNode(workspace, {
        title,
        promptMarkdown: "Content",
        blockTypes: ["implementation"]
      });
    const { tasks } = await runtime.getGraphViewModel(workspace);
    const [a, b, c] = tasks.map((t) => t.taskId);
    if (mode !== "add")
      expect(await bridge.addDependencyEdge(ref, a, b)).toMatchObject({ ok: true });
    const before = await runtime.getGraphViewModel(workspace);
    const layout = await runtime.getDesktopLayout(workspace);
    const snapshot = { ...layout, nodes: layout.nodes.map((node) => ({ ...node, x: 123 })) };
    let hit = false;
    gate.mockImplementation(async (phase) => {
      if (phase !== "published" || hit) return;
      hit = true;
      await settings.mergePatch({ planweaveHome: join(base, "other") });
      captureDesktopInspectorHome();
    });
    const result = await (mode === "add"
      ? bridge.addDependencyEdge(ref, a, b, before.graphVersion, snapshot)
      : mode === "remove"
        ? bridge.removeDependencyEdge(ref, a, b, before.graphVersion, snapshot)
        : bridge.reconnectDependencyEdge(ref, a, b, a, c, before.graphVersion, snapshot));
    expect(hit).toBe(true);
    gate.mockReset();
    await settings.mergePatch({ planweaveHome: home.home });
    captureDesktopInspectorHome();
    const after = await runtime.getGraphViewModel(workspace);
    expect(after.graphVersion).not.toBe(before.graphVersion);
    expect(result).toMatchObject({ ok: true, committed: { graphVersion: after.graphVersion } });
    expect((await runtime.getDesktopLayout(workspace)).nodes).toEqual(snapshot.nodes);
    expect(history(root)).toHaveLength(mode === "add" ? 4 : 5);
    expect(await bridge.undoPlanGraphCommand(ref, owner)).toMatchObject({
      ok: true,
      graphVersion: before.graphVersion
    });
    expect(await bridge.redoPlanGraphCommand(ref, owner)).toMatchObject({
      ok: true,
      graphVersion: after.graphVersion
    });
  });
});

describe.each([
  "managed",
  "external"
] as const)("additional canvas publication checks in %s", (kind) => {
  it.each([
    "bulk",
    "parallel",
    "undo-bulk",
    "review"
  ] as const)("settles %s at publication", async (mode) => {
    const {
      runtime,
      workspace,
      owner,
      root,
      ref,
      bridge,
      settings,
      base,
      home,
      captureDesktopInspectorHome,
      project
    } = await setup(kind);
    const initial = await runtime.getGraphViewModel(workspace);
    const task = initial.tasks[0].taskId;
    const blockRef = `${task}#B-001`;
    const auth = <T>(run: () => Promise<T>) =>
      runtime.withDesktopWorkspaceWrite(
        { expectedIdentity: owner, projectRoot: project.rootPath, checkSession: () => true },
        run
      );
    const bulk = () =>
      auth(() =>
        runtime.bulkUpdateBlocks(workspace, [{ blockRef, fields: { title: "Batch change" } }])
      );
    if (mode === "undo-bulk") expect(await bulk()).toMatchObject({ ok: true });
    const before = await runtime.getGraphViewModel(workspace);
    const pipeline = await bridge.getReviewPipeline(ref, task);
    let hit = false;
    gate.mockImplementation(async (phase) => {
      if (phase !== "published" || hit) return;
      hit = true;
      await settings.mergePatch({ planweaveHome: join(base, "other") });
      captureDesktopInspectorHome();
    });
    const result = await (mode === "bulk"
      ? bulk()
      : mode === "undo-bulk"
        ? bridge.undoPlanGraphCommand(ref, owner)
        : mode === "review"
          ? bridge.updateReviewPipeline(ref, task, {
              steps: [],
              packageDefaults: {
                ...pipeline.packageDefaults,
                maxFeedbackCycles: pipeline.packageDefaults.maxFeedbackCycles === 2 ? 3 : 2
              }
            })
          : auth(() =>
              runtime.bulkUpdateParallelPolicy(workspace, {
                blocks: [{ blockRef, input: { sharedResources: ["test-runner"] } }]
              })
            ));
    expect(hit).toBe(true);
    gate.mockReset();
    await settings.mergePatch({ planweaveHome: home.home });
    captureDesktopInspectorHome();
    const after = await runtime.getGraphViewModel(workspace);
    expect(after.graphVersion).not.toBe(before.graphVersion);
    expect(result).toMatchObject({ ok: true, committed: { graphVersion: after.graphVersion } });
    expect(history(root)).toEqual([
      { id: 1, undone: 0 },
      { id: 2, undone: mode === "undo-bulk" ? 1 : 0 }
    ]);
    const undo = () => bridge.undoPlanGraphCommand(ref, owner);
    const redo = () => bridge.redoPlanGraphCommand(ref, owner);
    expect(await (mode === "undo-bulk" ? redo() : undo())).toMatchObject({
      ok: true,
      graphVersion: before.graphVersion
    });
    expect(await (mode === "undo-bulk" ? undo() : redo())).toMatchObject({
      ok: true,
      graphVersion: after.graphVersion
    });
  });
});
