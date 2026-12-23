import * as locks from "../fs/withProjectMutationLock.js";
import { projectInstanceIdentity } from "../projectInstance.js";
import {
  cp,
  rename,
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopPackageFileSnapshot,
  detectDesktopPackageFileChanges,
  getProjectOverview,
  getGraphViewModel,
  redoDesktopPlanGraphCommand,
  refreshPackageFileChanges,
  removeBlock,
  selectTaskCanvas,
  undoDesktopPlanGraphCommand,
  updateTaskTitle
} from "../desktop/index.js";
import { writeJsonFile } from "../json.js";
import { loadPackage } from "../package/loadPackage.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canonicalProjectCanvasNode,
  loadProjectGraph,
  resolveProjectCanvasWorkspace,
  writeProjectGraph
} from "../projectGraph/index.js";
import type { PackageWorkspaceRef, ProjectWorkspace } from "../types.js";
import { basicManifest, createTestWorkspace, writePromptFiles } from "./promptTestHelpers.js";

afterEach(() => {
  delete process.env.PLANWEAVE_HOME;
  delete process.env.PLANWEAVE_DESKTOP_SETTINGS_FILE;
});

async function position(root: PackageWorkspaceRef) {
  const store = await createSqlitePlanGraphStore({ projectRoot: root });
  const undo = await store.log.latestUndoable();
  const redo = await store.log.latestRedoable();
  return { cursor: undo?.id ?? null, redo: redo?.id ?? null, canUndo: !!undo, canRedo: !!redo };
}

async function mixedCanvases() {
  const { root } = await createTestWorkspace();
  const { workspace, manifest } = await loadProjectGraph(root);
  await writeProjectGraph(workspace, {
    ...manifest,
    canvases: [
      ...manifest.canvases,
      ...["peer", "third"].map((id) => canonicalProjectCanvasNode({ id, title: id }))
    ]
  });
  const [canvas, peer, third] = await Promise.all(
    ["default", "peer", "third"].map(async (id) => {
      if (id !== "default") {
        const { manifestFile, packageDir } = await resolveProjectCanvasWorkspace(root, id);
        const localManifest = basicManifest();
        localManifest.nodes[0].title = `Task in ${id}`;
        await writePromptFiles(packageDir, localManifest);
        await writeJsonFile(manifestFile, localManifest);
      }
      return resolveProjectCanvasWorkspace(root, id);
    })
  );
  return { root, canvas, peer, third };
}

async function writeExternalTitle(canvas: ProjectWorkspace) {
  const { manifest } = await loadPackage(canvas);
  await writeJsonFile(canvas.manifestFile, {
    ...manifest,
    nodes: manifest.nodes.map((node) => ({ ...node, title: "External canvas edit" }))
  });
}

async function setup(link: boolean, earlier: boolean) {
  const f = await createTestWorkspace();
  const path = join(f.init.workspace.packageDir, "nodes/T-001/blocks/R-001.prompt.md");
  const target = join(f.init.workspace.packageDir, "target.md");
  if (link) {
    await writeFile(target, "# Saved review\r\n中文\r\n");
    await rm(path);
    await symlink("../../../target.md", path);
  }
  await createDesktopPackageFileSnapshot(f.root);
  await refreshPackageFileChanges(f.root);
  if (earlier) expect((await updateTaskTitle(f.root, "T-001", "Earlier local edit")).ok).toBe(true);
  return { ...f, path, target };
}

describe("file sync preserves the current undo and redo position", () => {
  it.each([
    ["undo", "before"],
    ["redo", "before"],
    ["undo", "queued"],
    ["redo", "queued"]
  ] as const)("refuses %s from the original instance on an identical restored workspace (%s)", async (direction, timing) => {
    const { root, canvas, peer } = await mixedCanvases();
    await selectTaskCanvas(root, "peer");
    const owner = projectInstanceIdentity(await getProjectOverview(root));
    if (direction === "redo") expect((await undoDesktopPlanGraphCommand(peer)).ok).toBe(true);
    const cursor = await position(canvas);
    const readActive = () =>
      readFile(join(owner.workspaceRoot, "desktop", "active-canvas.json"), "utf8");
    const before = await readActive();
    const original = `${owner.workspaceRoot}-original`;
    const replace = async () => {
      await rename(owner.workspaceRoot, original);
      await cp(original, owner.workspaceRoot, { recursive: true });
    };
    const apply = direction === "undo" ? undoDesktopPlanGraphCommand : redoDesktopPlanGraphCommand;
    const resolveTarget = () =>
      resolveProjectCanvasWorkspace(root, direction === "undo" ? "peer" : "default");
    if (timing === "before") {
      await replace();
      await expect(apply(await resolveTarget(), owner)).rejects.toThrow(
        /project workspace identity changed/
      );
    } else {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const held = locks.withProjectMutationLock(owner.workspaceRoot, async () => {
        entered.resolve();
        await release.promise;
      });
      await Promise.race([entered.promise, held]);
      const lock = vi.spyOn(locks, "withProjectMutationLock");
      const rejected = expect(apply(await resolveTarget(), owner)).rejects.toThrow(
        /project workspace identity changed/
      );
      try {
        await vi.waitFor(() =>
          expect(lock).toHaveBeenCalledWith(owner.workspaceRoot, expect.any(Function))
        );
        await replace();
      } finally {
        release.resolve();
        lock.mockRestore();
        await held;
      }
      await rejected;
    }
    const replacement = projectInstanceIdentity(await getProjectOverview(root));
    expect(replacement.workspaceDirectoryIdentity).not.toEqual(owner.workspaceDirectoryIdentity);
    expect(await readActive()).toEqual(before);
    const target = await resolveTarget();
    expect(await position(target)).toEqual(cursor);
    expect((await apply(target, replacement)).ok).toBe(true);
    expect(JSON.parse(await readActive()).activeCanvasId).toBe(
      direction === "undo" ? "default" : "peer"
    );
    expect(await position(target)).toMatchObject(
      direction === "undo" ? { cursor: null, redo: 1 } : { cursor: 1, redo: null }
    );
  });
  it.each([
    "peer",
    "same-canvas",
    "legacy-root"
  ] as const)("handles malformed history according to canvas ownership (%s)", async (ownership) => {
    const { canvas, peer, third } = await mixedCanvases();
    await expect(updateTaskTitle(canvas, "T-001", "Current edit")).resolves.toMatchObject({
      ok: true
    });
    const localId = (await position(canvas)).cursor;
    await expect(updateTaskTitle(peer, "T-001", "Peer edit")).resolves.toMatchObject({ ok: true });
    const peerId = (await position(peer)).cursor;
    await expect(updateTaskTitle(third, "T-001", "Third edit")).resolves.toMatchObject({
      ok: true
    });
    const thirdId = (await position(third)).cursor;
    const store = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(store.indexPath);
    try {
      const damagedId = ownership === "same-canvas" ? localId : peerId;
      db.prepare("UPDATE operation_log SET command_json = ? WHERE id = ?").run("{", damagedId);
      if (ownership === "legacy-root") {
        db.prepare("UPDATE operation_log SET workspace_ref_json = NULL WHERE id = ?").run(
          damagedId
        );
      }
      const rows = () =>
        db.prepare("SELECT id, command_json, undone_at FROM operation_log ORDER BY id").all();
      if (ownership === "peer") {
        await expect(undoDesktopPlanGraphCommand(third)).resolves.toMatchObject({ ok: true });
        const beforeInvalidReplay = rows();
        await expect(undoDesktopPlanGraphCommand(peer)).resolves.toMatchObject({
          ok: false,
          diagnostics: [expect.objectContaining({ code: "history_command_invalid" })]
        });
        expect(rows()).toEqual(beforeInvalidReplay);
        await expect(redoDesktopPlanGraphCommand(third)).resolves.toMatchObject({ ok: true });
      }
      expect(await position(canvas)).toMatchObject({ cursor: thirdId, redo: null });
      await createDesktopPackageFileSnapshot(canvas);
      await writeExternalTitle(canvas);
      const before = rows();
      const result = await refreshPackageFileChanges(canvas, { changedPaths: ["manifest.json"] });
      const diskVersion = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
      if (ownership === "peer") {
        expect(result).toMatchObject({ ok: true, fullRefresh: true });
        expect((await store.load())?.graphVersion).toBe(diskVersion);
        expect(rows()).toEqual([]);
      } else {
        expect(result).toMatchObject({ ok: false });
        expect(result.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "plangraph_index_refresh_failed",
            message: expect.stringContaining(`command_json for operation ${damagedId}`)
          })
        );
        expect((await store.load())?.graphVersion).not.toBe(diskVersion);
        expect(rows()).toEqual(before);
      }
    } finally {
      db.close();
    }
  });

  it.each([
    false,
    true
  ])("uses the watched canvas boundaries among peer commands (legacy root row=%s)", async (legacy) => {
    const { canvas, peer, third } = await mixedCanvases();
    await expect(updateTaskTitle(peer, "T-001", "Peer edit")).resolves.toMatchObject({ ok: true });
    const peerId = (await position(peer)).cursor;
    await expect(updateTaskTitle(canvas, "T-001", "Default edit")).resolves.toMatchObject({
      ok: true
    });
    const canvasId = (await position(canvas)).cursor;
    if (legacy) {
      const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
      const db = await openDatabase(indexPath);
      try {
        db.prepare("UPDATE operation_log SET workspace_ref_json = NULL WHERE id = ?").run(canvasId);
      } finally {
        db.close();
      }
    }
    await expect(updateTaskTitle(third, "T-001", "Third edit")).resolves.toMatchObject({
      ok: true
    });
    const thirdId = (await position(third)).cursor;
    await expect(undoDesktopPlanGraphCommand(third)).resolves.toMatchObject({ ok: true });
    await createDesktopPackageFileSnapshot(canvas);
    await expect(undoDesktopPlanGraphCommand(canvas)).resolves.toMatchObject({ ok: true });
    await expect(
      refreshPackageFileChanges(canvas, { changedPaths: ["manifest.json"] })
    ).resolves.toMatchObject({ ok: true, primed: false });
    expect(await position(canvas)).toMatchObject({ cursor: peerId, redo: canvasId });

    await expect(redoDesktopPlanGraphCommand(canvas)).resolves.toMatchObject({ ok: true });
    await expect(
      refreshPackageFileChanges(canvas, { changedPaths: ["manifest.json"] })
    ).resolves.toMatchObject({ ok: true, primed: false });
    expect(await position(canvas)).toMatchObject({ cursor: canvasId, redo: thirdId });
    expect((await loadPackage(third)).manifest.nodes[0]?.title).toBe("Task in third");

    await createDesktopPackageFileSnapshot(peer);
    await writeExternalTitle(peer);
    await expect(
      refreshPackageFileChanges(peer, { changedPaths: ["manifest.json"] })
    ).resolves.toMatchObject({ ok: true, primed: false });
    expect(await position(canvas)).toMatchObject({ cursor: null, redo: null });
    expect((await loadPackage(peer)).manifest.nodes[0]?.title).toBe("External canvas edit");
  });

  it.each([
    "format",
    "title",
    "prompt"
  ] as const)("retains the peer redo only for equivalent watched package content (%s)", async (change) => {
    const { root, canvas, peer } = await mixedCanvases();
    await selectTaskCanvas(root, "peer");
    const saved = await position(canvas);
    expect(saved.cursor).toBe(1);
    await createDesktopPackageFileSnapshot(peer);
    await expect(undoDesktopPlanGraphCommand(peer)).resolves.toMatchObject({ ok: true });
    const before = await position(canvas);
    expect(before).toMatchObject({ cursor: null, redo: 1 });
    const manifest = await readFile(peer.manifestFile, "utf8");
    if (change === "title") await writeExternalTitle(peer);
    else await writeFile(peer.manifestFile, `${manifest}\n`);
    if (change === "prompt")
      await writeFile(join(peer.packageDir, "nodes/T-001/prompt.md"), "Changed prompt content");
    const result = await refreshPackageFileChanges(peer, { changedPaths: ["manifest.json"] });
    expect(result).toMatchObject({ ok: true, fullRefresh: true });
    if (change === "format") {
      expect(await position(canvas)).toEqual(before);
      await expect(redoDesktopPlanGraphCommand(canvas)).resolves.toMatchObject({ ok: true });
      expect(await position(canvas)).toEqual(saved);
    } else {
      expect(await position(canvas)).toMatchObject({ cursor: null, redo: null });
      await expect(redoDesktopPlanGraphCommand(canvas)).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "history_empty" })]
      });
    }
  });

  it.each([
    "project",
    "peer"
  ] as const)("preserves unrelated %s history on an unchanged canvas notice and clears it on external drift", async (scope) => {
    const { root, canvas, peer } = await mixedCanvases();
    const edited =
      scope === "project"
        ? await executePlanGraphCommand({
            projectRoot: canvas,
            command: { type: "addCanvasDependency", fromCanvasId: "peer", toCanvasId: "third" }
          })
        : await updateTaskTitle(peer, "T-001", "Peer edit");
    expect(edited).toMatchObject({ ok: true });
    const before = await position(canvas);
    await createDesktopPackageFileSnapshot(canvas);
    const saved = await readFile(canvas.manifestFile);
    await writeFile(canvas.manifestFile, saved);
    await expect(
      refreshPackageFileChanges(canvas, { changedPaths: ["manifest.json"] })
    ).resolves.toMatchObject({ ok: true, fullRefresh: false });
    expect(await position(canvas)).toEqual(before);

    if (scope === "project") {
      const { workspace, manifest } = await loadProjectGraph(root);
      await writeProjectGraph(workspace, {
        ...manifest,
        canvases: manifest.canvases.map((item) =>
          item.id === "peer" ? { ...item, title: "External project edit" } : item
        )
      });
      await expect(undoDesktopPlanGraphCommand(canvas)).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      });
      expect(await position(canvas)).toEqual(before);
    }

    await writeExternalTitle(canvas);
    await expect(
      refreshPackageFileChanges(canvas, { changedPaths: ["manifest.json"] })
    ).resolves.toMatchObject({ ok: true, fullRefresh: true });
    expect(await position(canvas)).toMatchObject({ cursor: null, redo: null });
  });

  it.each(
    [false, true].flatMap((link) =>
      [false, true].flatMap((earlier) =>
        ["detect", "refresh"].map((mode) => ({ link, earlier, mode }))
      )
    )
  )("keeps two cycles with link=$link earlier=$earlier through $mode", async ({
    link,
    earlier,
    mode
  }) => {
    const f = await setup(link, earlier);
    const before = await readFile(f.path);
    const initial = await position(f.root);
    const versionBefore = (await getGraphViewModel(f.root)).graphVersion;
    expect((await removeBlock(f.root, "T-001#R-001")).ok).toBe(true);
    const after = await position(f.root);
    const manifestAfter = await readFile(f.init.workspace.manifestFile);
    const versionAfter = (await getGraphViewModel(f.root)).graphVersion;
    for (let cycle = 0; cycle < 2; cycle++) {
      const snapshot = await createDesktopPackageFileSnapshot(f.root);
      expect((await undoDesktopPlanGraphCommand(f.root)).ok).toBe(true);
      const manifestBefore = await readFile(f.init.workspace.manifestFile);
      const expected = {
        cursor: initial.cursor,
        redo: after.cursor,
        canUndo: earlier,
        canRedo: true
      };
      expect(await position(f.root)).toEqual(expected);
      const synced =
        mode === "detect"
          ? await detectDesktopPackageFileChanges(f.root, snapshot.snapshotId)
          : await refreshPackageFileChanges(f.root, {
              changedPaths: ["manifest.json", "nodes/T-001/blocks/R-001.prompt.md"]
            });
      expect(synced).toMatchObject({ ok: true, primed: false });
      expect(await position(f.root)).toEqual(expected);
      expect((await getGraphViewModel(f.root)).graphVersion).toBe(versionBefore);
      await expect(readFile(f.init.workspace.manifestFile)).resolves.toEqual(manifestBefore);
      await expect(readFile(f.path)).resolves.toEqual(before);
      if (link) {
        expect((await lstat(f.path)).isSymbolicLink()).toBe(true);
        expect(await readlink(f.path)).toBe("../../../target.md");
        await expect(readFile(f.target)).resolves.toEqual(before);
      }
      await createDesktopPackageFileSnapshot(f.root);
      expect((await redoDesktopPlanGraphCommand(f.root)).ok).toBe(true);
      const redetected =
        mode === "detect"
          ? await detectDesktopPackageFileChanges(f.root)
          : await refreshPackageFileChanges(f.root, { changedPaths: ["manifest.json"] });
      expect(redetected.ok).toBe(true);
      expect(await position(f.root)).toEqual(after);
      expect((await getGraphViewModel(f.root)).graphVersion).toBe(versionAfter);
      await expect(readFile(f.init.workspace.manifestFile)).resolves.toEqual(manifestAfter);
      await expect(lstat(f.path)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("retains the history cursor on a same-content shared notification and clears it after an external edit", async () => {
    const manifest = basicManifest();
    const f = await createTestWorkspace(manifest);
    const shared = "shared/source.md";
    const path = join(f.init.workspace.packageDir, shared);
    await mkdir(join(f.init.workspace.packageDir, "shared"));
    await writeFile(path, "Shared history baseline");
    manifest.nodes[0].prompt = shared;
    await writeJsonFile(f.init.workspace.manifestFile, manifest);
    expect((await updateTaskTitle(f.root, "T-001", "Earlier local edit")).ok).toBe(true);
    await createDesktopPackageFileSnapshot(f.root);
    const earlier = await position(f.root);

    await writeFile(path, "Shared history baseline");
    await expect(
      refreshPackageFileChanges(f.root, { changedPaths: [shared] })
    ).resolves.toMatchObject({
      ok: true,
      dirtyPromptRefs: [],
      refreshedPromptCount: 0
    });
    expect(await position(f.root)).toEqual(earlier);

    await writeFile(path, "Shared external edit");
    await expect(
      refreshPackageFileChanges(f.root, { changedPaths: ["package/shared"] })
    ).resolves.toMatchObject({
      ok: true,
      dirtyPromptRefs: ["T-001"]
    });
    expect(await position(f.root)).toEqual({
      cursor: null,
      redo: null,
      canUndo: false,
      canRedo: false
    });
  });

  it.each([
    false,
    true
  ])("invalidates redo after an actual external edit (earlier=%s)", async (earlier) => {
    const f = await setup(false, earlier);
    expect((await removeBlock(f.root, "T-001#R-001")).ok).toBe(true);
    const snapshot = await createDesktopPackageFileSnapshot(f.root);
    expect((await undoDesktopPlanGraphCommand(f.root)).ok).toBe(true);
    const external = "# External prompt mutation\r\n";
    await writeFile(f.path, external);
    expect((await detectDesktopPackageFileChanges(f.root, snapshot.snapshotId)).ok).toBe(true);
    expect(await position(f.root)).toEqual({
      cursor: null,
      redo: null,
      canUndo: false,
      canRedo: false
    });
    await expect(redoDesktopPlanGraphCommand(f.root)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "history_empty" })]
    });
    await expect(readFile(f.path, "utf8")).resolves.toBe(external);
  });
});
