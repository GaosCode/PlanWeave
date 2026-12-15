import * as fs from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getDesktopGraphDiagnostics } from "../desktop/diagnosticsApi.js";
import { validateExecutionReadiness } from "../graph/executionReadiness.js";
import * as quality from "../graph/validateGraphQuality.js";
import { writeJsonFile } from "../json.js";
import type { RuntimeState } from "../types.js";
import { basicManifest, createTestWorkspace } from "./promptTestHelpers.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

function countPromptReads() {
  return vi.mocked(fs.readFile).mock.calls.filter(([path]) => String(path).endsWith("prompt.md"))
    .length;
}

function emptyState(overrides: Partial<RuntimeState>): RuntimeState {
  return {
    currentRefs: [],
    currentFeedbackId: null,
    currentReviewBlockRef: null,
    tasks: {},
    blocks: {},
    feedback: {},
    ...overrides
  };
}

describe("getDesktopGraphDiagnostics", () => {
  it("reads each block prompt once, then only changed prompts, while refreshing state", async () => {
    const manifest = basicManifest({ includeSecondTask: true });
    const { root, init } = await createTestWorkspace(manifest);
    const paths = manifest.nodes.flatMap((task) =>
      task.blocks.map((block) => join(init.workspace.packageDir, block.prompt))
    );
    const changed = paths[2]!;
    const stamp = new Date("2021-01-01T00:00:00Z");
    await fs.writeFile(paths[0]!, "shared\n");
    await fs.writeFile(paths[1]!, " shared ");
    await fs.writeFile(changed, "unique");
    await fs.utimes(changed, stamp, stamp);
    vi.mocked(fs.readFile).mockClear();
    const initial = await getDesktopGraphDiagnostics(root);
    expect(countPromptReads()).toBe(paths.length);
    expect(initial.graphQuality.diagnostics.map((item) => item.code)).not.toContain(
      "prompt_duplicate_many"
    );
    vi.mocked(fs.readFile).mockClear();
    expect(await getDesktopGraphDiagnostics(root)).toEqual(initial);
    expect(countPromptReads()).toBe(0);

    await fs.writeFile(changed, "shared");
    await fs.utimes(changed, stamp, stamp);
    await writeJsonFile(
      init.workspace.stateFile,
      emptyState({
        blocks: { "T-001#B-001": { status: "blocked", blockedReason: "waiting" } }
      })
    );
    const updated = await getDesktopGraphDiagnostics(root);
    expect(countPromptReads()).toBe(1);
    expect(updated.graphQuality.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "prompt_duplicate_many",
        affectedIds: ["T-001#B-001", "T-001#R-001", "T-002#B-001"]
      })
    );
    expect(updated.executionReadiness).not.toEqual(initial.executionReadiness);
    expect(updated.executionReadiness).toEqual(
      await validateExecutionReadiness({ projectRoot: root })
    );
    expect(updated.graphQuality).toEqual(await quality.validateGraphQuality({ projectRoot: root }));
  });

  it("retries a transient read failure even if the file metadata stays unchanged", async () => {
    const { root } = await createTestWorkspace();
    const read = vi.spyOn(quality, "readPromptGroupKey").mockRejectedValueOnce(new Error("busy"));
    try {
      const failed = await getDesktopGraphDiagnostics(root);
      expect(failed.graphQuality.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "prompt_heuristic_read_failed",
          affectedIds: ["T-001#B-001"]
        })
      );
      read.mockClear();
      const retried = await getDesktopGraphDiagnostics(root);
      expect(read).toHaveBeenCalledTimes(1);
      expect(retried.graphQuality.diagnostics.map((item) => item.code)).not.toContain(
        "prompt_heuristic_read_failed"
      );
    } finally {
      read.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")(
    "deduplicates aliases and rejects a retargeted external link",
    async () => {
      const { root, init } = await createTestWorkspace();
      const blocks = join(init.workspace.packageDir, "nodes/T-001/blocks");
      const alias = join(blocks, "R-001.prompt.md");
      await fs.rename(alias, `${alias}.old`);
      await fs.symlink(join(blocks, "B-001.prompt.md"), alias);
      vi.mocked(fs.readFile).mockClear();
      await getDesktopGraphDiagnostics(root);
      expect(countPromptReads()).toBe(1);
      await fs.rename(alias, `${alias}.link`);
      const outside = join(root, "external.prompt.md");
      await fs.writeFile(outside, "external");
      await fs.symlink(outside, alias);
      vi.mocked(fs.readFile).mockClear();
      const changed = await getDesktopGraphDiagnostics(root);
      expect(countPromptReads()).toBe(0);
      expect(changed.graphQuality.diagnostics.map((item) => item.code)).toEqual(
        expect.arrayContaining(["package_path_outside", "prompt_heuristic_read_failed"])
      );
    }
  );

  it("reports missing prompts after a warm read and rechecks restored files", async () => {
    const { root, init } = await createTestWorkspace();
    const path = join(init.workspace.packageDir, "nodes/T-001/blocks/B-001.prompt.md");
    await getDesktopGraphDiagnostics(root);
    await fs.rename(path, `${path}.old`);
    const broken = await getDesktopGraphDiagnostics(root);
    expect(broken.graphQuality).toEqual(await quality.validateGraphQuality({ projectRoot: root }));
    expect(broken.graphQuality.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "prompt_heuristic_read_failed",
        affectedIds: ["T-001#B-001"]
      })
    );
    await fs.rename(`${path}.old`, path);
    const restored = await getDesktopGraphDiagnostics(root);
    expect(restored.graphQuality.diagnostics.map((item) => item.code)).not.toContain(
      "prompt_heuristic_read_failed"
    );
  });

  it("maps graph quality diagnostics into desktop diagnostics with repair metadata", async () => {
    const { root } = await createTestWorkspace(basicManifest({ includeSecondTask: true }));

    const result = await getDesktopGraphDiagnostics(root);

    expect(result.graphQuality.ok).toBe(true);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "task_orphaned",
        source: "graph_quality",
        severity: "warning",
        suggestedTool: "add_task_dependency"
      })
    );
  });

  it("maps execution readiness diagnostics into desktop diagnostics", async () => {
    const { init, root } = await createTestWorkspace();
    await writeJsonFile(
      init.workspace.stateFile,
      emptyState({
        blocks: {
          "T-001#B-001": { status: "blocked", blockedReason: "external dependency" },
          "T-001#R-001": { status: "planned" }
        }
      })
    );

    const result = await getDesktopGraphDiagnostics(root);

    expect(result.executionReadiness.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "no_ready_blocks",
        source: "execution_readiness",
        severity: "error",
        suggestedTool: "validate_project"
      })
    );
  });
});
