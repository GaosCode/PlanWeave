import type { CanvasRuntimeStatusProjection } from "@planweave-ai/collaboration-protocol/canvas/status";
import { describe, expect, it, vi } from "vitest";
import {
  basicManifest,
  createTestWorkspace
} from "../../../runtime/src/__tests__/promptTestHelpers.js";
import { captureAuthorizedCanvasContent } from "../../../runtime/src/desktop/authorizedCanvasContent.js";
import { readAuthorizedCanvasRuntimeStatus } from "../../../runtime/src/desktop/canvasRuntimeStatus.js";
import { buildResetCanvasRuntimeStatusProjection } from "../../../runtime/src/desktop/resetCanvasRuntimeStatus.js";
import { CanvasRuntimeStatusRepository } from "../canvas/runtimeStatusRepository.js";
import { applyMigrations } from "../migrations.js";
import { openServerDatabase } from "../sqlite.js";

function observeScans(blocks: number, operation: () => CanvasRuntimeStatusProjection) {
  const entries = Object.entries;
  let rows = 0;
  const spy = vi.spyOn(Object, "entries").mockImplementation((object) => {
    const result = entries(object);
    if (
      result.length === blocks &&
      result[0][0] === "T-001#B-001" &&
      Object.hasOwn(result[0][1], "status")
    ) {
      rows += result.length;
    }
    return result;
  });
  try {
    const value = operation();
    return { value, rows };
  } finally {
    spy.mockRestore();
  }
}

describe("shared status traversal bounds", () => {
  it.each([150, 300, 600])("checks references once per snapshot at %i blocks", async (count) => {
    const manifest = basicManifest({ parallel: true, maxConcurrent: 2 });
    const template = manifest.nodes[0];
    manifest.nodes = Array.from({ length: count / 2 }, (_, index) => {
      const id = `T-${String(index + 1).padStart(3, "0")}`;
      return {
        ...template,
        id,
        prompt: `nodes/${id}/prompt.md`,
        blocks: template.blocks.map((block) => ({
          ...block,
          prompt: `nodes/${id}/blocks/${block.id}.prompt.md`
        }))
      };
    });
    const {
      init: { workspace }
    } = await createTestWorkspace(manifest, { trustPackageExecutors: false });
    const scope = { workspaceId: "w", projectId: "p", canvasId: "default" };
    const capturedAt = "2026-08-21T00:00:00.000Z";
    const initial = await readAuthorizedCanvasRuntimeStatus({
      projectRoot: workspace,
      canvasId: scope.canvasId,
      expectedPackageDir: workspace.packageDir,
      scope,
      capturedAt
    });
    const { content } = await captureAuthorizedCanvasContent({ projectRoot: workspace });
    const reset = observeScans(count, () =>
      buildResetCanvasRuntimeStatusProjection({
        content,
        scope,
        capturedAt,
        packageFingerprint: initial.packageFingerprint
      })
    );
    expect(reset.value).toEqual(initial);
    expect.soft(reset.rows).toBeLessThanOrEqual(count);
    const database = await openServerDatabase(":memory:", 5_000);
    try {
      applyMigrations(database);
      const statuses = new CanvasRuntimeStatusRepository(database);
      statuses.replaceFromExecution(initial);
      const active = structuredClone(initial);
      active.tasks[0].status = "in_progress";
      active.blocks[0].status = "in_progress";
      active.blocks[0].dispatchable = false;
      const merged = observeScans(
        count,
        () =>
          statuses.mergeRemoteMutationFromExecution(active, active.blocks[0].ref, manifest).status
      );
      expect(merged.value).toEqual(active);
      expect(merged.value.blocks.filter((block) => block.dispatchable)).toHaveLength(count / 2 - 1);
      expect(merged.rows).toBeLessThanOrEqual(2 * count);
    } finally {
      database.close();
    }
  });
});
