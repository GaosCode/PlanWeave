import { createHash } from "node:crypto";
import { cp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  archiveTaskCanvas,
  createTaskCanvas,
  resolveTaskCanvasWorkspace
} from "../desktop/canvasApi.js";
import { selectTaskCanvas } from "../desktop/canvasSelectionApi.js";
import * as json from "../json.js";
import {
  capturePackageSnapshot,
  packageSnapshotSourceRevision,
  restorePackageSnapshot
} from "../package/packageSnapshot.js";
import { ImportTransaction } from "../package/importTransaction.js";
import { writeNewCanvasStorageIdentity } from "../package/packageStorageIdentity.js";
import { executePlanGraphCommand, undoPlanGraphCommand } from "../plangraph/index.js";
import {
  canvasWithOrderedDependencies,
  inspectCanvasHistory,
  removeFirst
} from "./canvasDependencyHistoryTestHelpers.js";
import { createTestWorkspace } from "./promptTestHelpers.js";

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("package snapshots", () => {
  it("captures a non-persistent path envelope and restores the package atomically", async () => {
    const { root, init } = await createTestWorkspace();
    roots.push(root);
    const captured = await capturePackageSnapshot({ projectRoot: root });
    const capturedAgain = await capturePackageSnapshot({ projectRoot: root });
    expect(captured.snapshot).not.toHaveProperty("packageDir");
    expect(capturedAgain.snapshot.sourceRevision).toBe(captured.snapshot.sourceRevision);
    expect(packageSnapshotSourceRevision(captured.snapshot.digestManifest)).toBe(
      captured.snapshot.sourceRevision
    );
    expect(captured.resolvedPackageDir).toBe(init.workspace.packageDir);
    await writeFile(init.workspace.manifestFile, "{}", "utf8");
    await restorePackageSnapshot({
      projectRoot: root,
      expectedPackageDir: init.workspace.packageDir,
      snapshot: captured.snapshot
    });
    expect(JSON.parse(await readFile(init.workspace.manifestFile, "utf8")).project.title).toBe(
      "Test Plan"
    );
  });

  it("rolls back a failed package replacement without touching the original", async () => {
    const { root, init } = await createTestWorkspace();
    roots.push(root);
    const captured = await capturePackageSnapshot({ projectRoot: root });
    vi.spyOn(ImportTransaction.prototype, "commit").mockRejectedValue(new Error("commit-failure"));
    await expect(
      restorePackageSnapshot({
        projectRoot: root,
        expectedPackageDir: init.workspace.packageDir,
        snapshot: captured.snapshot
      })
    ).rejects.toThrow("commit-failure");
    expect(JSON.parse(await readFile(init.workspace.manifestFile, "utf8")).project.title).toBe(
      "Test Plan"
    );
  });

  it("validates the snapshot before beforeCommit and preserves the original on rejection", async () => {
    const { root, init } = await createTestWorkspace();
    roots.push(root);
    const captured = await capturePackageSnapshot({ projectRoot: root });
    const beforeCommit = vi.fn(() => {
      throw new Error("before-commit-failure");
    });
    const invalidManifest = {
      path: "manifest.json",
      content: "{}",
      digestSha256: createHash("sha256").update("{}").digest("hex"),
      sizeBytes: 2
    };
    const digestManifest = {
      ...captured.snapshot.digestManifest,
      manifest: { digestSha256: invalidManifest.digestSha256, sizeBytes: 2 },
      totalBytes:
        captured.snapshot.digestManifest.totalBytes -
        captured.snapshot.digestManifest.manifest.sizeBytes +
        2
    };
    await expect(
      restorePackageSnapshot({
        projectRoot: root,
        snapshot: {
          sourceRevision: packageSnapshotSourceRevision(digestManifest),
          digestManifest,
          files: [
            invalidManifest,
            ...captured.snapshot.files.filter((file) => file.path !== "manifest.json")
          ]
        },
        beforeCommit
      })
    ).rejects.toThrow();
    expect(beforeCommit).not.toHaveBeenCalled();
    const current = `\n${await readFile(init.workspace.manifestFile, "utf8")}`;
    await writeFile(init.workspace.manifestFile, current);
    await expect(
      restorePackageSnapshot({
        projectRoot: root,
        expectedPackageDir: init.workspace.packageDir,
        snapshot: captured.snapshot,
        beforeCommit
      })
    ).rejects.toThrow("before-commit-failure");
    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(await readFile(init.workspace.manifestFile, "utf8")).toBe(current);
  });

  it("lets an independent caller add another canvas while beforeCommit waits", async () => {
    const { root, init } = await createTestWorkspace();
    roots.push(root);
    const { snapshot } = await capturePackageSnapshot({ projectRoot: root });
    const prompt = join(init.workspace.packageDir, "nodes/T-001/prompt.md");
    await writeFile(prompt, "# Current prompt\n");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const restoring = restorePackageSnapshot({
      projectRoot: root,
      snapshot,
      beforeCommit: async () => {
        entered.resolve();
        await release.promise;
      }
    });
    await Promise.race([entered.promise, restoring]);
    const creating = createTaskCanvas(root, { name: "Independent canvas" });
    const deadline = new AbortController();
    try {
      const result = await Promise.race([
        creating,
        setTimeout(2_000, null, { signal: deadline.signal })
      ]);
      expect(result?.canvasId).toBeTruthy();
      expect(await readFile(prompt, "utf8")).toBe("# Current prompt\n");
    } finally {
      deadline.abort();
      release.resolve();
      await Promise.all([creating, restoring]);
    }
    expect(await readFile(prompt, "utf8")).toBe(
      snapshot.files.find((file) => file.path === "nodes/T-001/prompt.md")?.content
    );
  });

  it("does not leave restore artifacts when the target is archived during beforeCommit", async () => {
    const { root, init } = await createTestWorkspace();
    roots.push(root);
    const { canvasId } = await createTaskCanvas(root, { name: "Archived target" });
    await selectTaskCanvas(root, "default");
    const canvas = await resolveTaskCanvasWorkspace(root, canvasId);
    const { snapshot } = await capturePackageSnapshot({ projectRoot: canvas });
    const original = `\n${await readFile(canvas.manifestFile, "utf8")}`;
    await writeFile(canvas.manifestFile, original);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const restoring = restorePackageSnapshot({
      projectRoot: canvas,
      snapshot,
      beforeCommit: async () => {
        entered.resolve();
        await release.promise;
      }
    }).then(
      () => null,
      (error: unknown) => error
    );
    await Promise.race([entered.promise, restoring]);
    const archiving = archiveTaskCanvas(root, canvasId);
    const deadline = new AbortController();
    try {
      await expect(
        Promise.race([archiving, setTimeout(2_000, null, { signal: deadline.signal })])
      ).resolves.toMatchObject({ archivedCanvasId: canvasId, forced: false });
    } finally {
      deadline.abort();
      release.resolve();
      await Promise.all([restoring, archiving]);
    }
    expect.soft(await restoring).toMatchObject({
      name: "Error",
      message: expect.stringContaining("canvas storage identity changed")
    });
    const quarantine = join(init.workspace.workspaceRoot, "desktop", "canvas-quarantine");
    const archived = (await readdir(quarantine)).filter((name) => name.startsWith(`${canvasId}-`));
    expect(archived).toHaveLength(1);
    const archivedWorkspace = join(quarantine, archived[0]);
    expect(await readFile(join(archivedWorkspace, "package", "manifest.json"), "utf8")).toBe(
      original
    );
    expect(
      (await readdir(archivedWorkspace, { recursive: true })).filter(
        (path) => path.includes(".planweave-snapshot-") || path.endsWith("recovery.json")
      )
    ).toEqual([]);
  });

  it.each([
    "referenced prompt",
    "opaque file",
    "identical package replacement",
    "canvas storage generation"
  ] as const)("preserves a concurrent same-package %s change", async (change) => {
    const { root, init } = await createTestWorkspace();
    roots.push(root);
    const { packageDir, manifestFile } = init.workspace;
    const { snapshot } = await capturePackageSnapshot({ projectRoot: root });
    const originalManifest = await readFile(manifestFile);
    const canvas = await resolveTaskCanvasWorkspace(root, "default");
    const changedFile = join(
      packageDir,
      change === "referenced prompt" ? "nodes/T-001/prompt.md" : "retained.txt"
    );
    const replacement = join(root, "replacement");
    await expect(
      restorePackageSnapshot({
        projectRoot: root,
        canvasId: "default",
        snapshot,
        beforeCommit: async () => {
          if (change === "identical package replacement") {
            await cp(packageDir, replacement, { recursive: true });
            await rename(packageDir, join(root, "original-package"));
            await rename(replacement, packageDir);
          } else if (change === "canvas storage generation") {
            await writeNewCanvasStorageIdentity(canvas);
          } else {
            await writeFile(changedFile, "# Concurrent revision\n");
          }
        }
      })
    ).rejects.toThrow(/package_snapshot_conflict|storage identity changed/);
    expect(await readFile(manifestFile)).toEqual(originalManifest);
    if (change === "referenced prompt" || change === "opaque file") {
      expect(await readFile(changedFile, "utf8")).toBe("# Concurrent revision\n");
    }
    if (change === "canvas storage generation") {
      const current = await resolveTaskCanvasWorkspace(root, "default");
      expect(current.packageStorageIdentity).not.toBe(canvas.packageStorageIdentity);
    }
  });

  it.each([
    "edit",
    "replay"
  ] as const)("protects an interrupted canvas %s that begins inside beforeCommit", async (kind) => {
    const { root, canvas, crossId } = await canvasWithOrderedDependencies(true);
    roots.push(root);
    const { snapshot } = await capturePackageSnapshot({ projectRoot: canvas });
    const remove = () => executePlanGraphCommand({ projectRoot: canvas, command: removeFirst });
    const undo = () => undoPlanGraphCommand({ projectRoot: canvas });
    const last = kind === "edit" ? crossId : (await remove()).operationId;
    if (last === undefined) throw new Error("Expected a history entry");
    const before = await inspectCanvasHistory(canvas, last);
    const operation = kind === "edit" ? remove : undo;
    await expect(
      restorePackageSnapshot({
        projectRoot: canvas,
        snapshot,
        beforeCommit: async () => {
          const write = json.writeJsonFile;
          const fault = vi
            .spyOn(json, "writeJsonFile")
            .mockImplementation(async (path, ...args) => {
              if (path === canvas.manifestFile) throw new Error("interrupted package write");
              return write(path, ...args);
            });
          try {
            await expect(operation()).rejects.toThrow("interrupted package write");
          } finally {
            fault.mockRestore();
          }
        }
      })
    ).rejects.toMatchObject({ code: "graph_version_conflict" });
    expect(await inspectCanvasHistory(canvas, last)).toEqual(before);
    const recovered = await operation();
    expect(recovered.ok).toBe(true);
    expect(recovered.operationId).toBe(kind === "edit" ? last + 1 : last);
  });
});
