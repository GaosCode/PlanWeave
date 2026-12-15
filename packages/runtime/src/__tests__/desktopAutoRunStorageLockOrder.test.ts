import { dirname } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import * as json from "../json.js";
import {
  inspectPendingTransitionsForWorkspace,
  pendingTransitionPath,
  recoverAllPendingTransitions
} from "../desktop/autoRunTransition.js";
import { createTestWorkspace } from "./promptTestHelpers.js";
import { observeAutoRunStorageLockOrder } from "./helpers/autoRunStorageLockOrderProcessFixture.js";

describe("Auto Run storage and transition lock order", () => {
  it("skips absent intents without opening them and detects later damage in history order", async () => {
    const {
      init: { workspace }
    } = await createTestWorkspace();
    const runs = Array.from(
      { length: 65 },
      (_, i) => `DESKTOP-RUN-${String(i + 1).padStart(4, "0")}`
    );
    for (const id of runs) {
      await mkdir(dirname(pendingTransitionPath(workspace, id)), { recursive: true });
    }
    const list = async () => runs;
    const reads = vi.spyOn(json, "readJsonFile");
    try {
      expect(await recoverAllPendingTransitions(workspace, list)).toEqual([]);
      expect(await inspectPendingTransitionsForWorkspace(workspace, list)).toEqual([]);
      expect(
        reads.mock.calls.filter(([path]) => path.endsWith("pending-transition.json"))
      ).toHaveLength(0);
      const damaged = [runs[0]!, runs[32]!, runs[64]!];
      for (const id of damaged) await writeFile(pendingTransitionPath(workspace, id), "{");
      for (const check of [inspectPendingTransitionsForWorkspace, recoverAllPendingTransitions]) {
        const issues = await check(workspace, list);
        expect(issues.map((issue) => issue.runId)).toEqual(damaged);
        expect(
          issues.every((issue) => issue.code === "auto_run_pending_transition_unreadable")
        ).toBe(true);
      }
    } finally {
      reads.mockRestore();
    }
  });

  it("observes an intent created while an earlier history entry is being inspected", async () => {
    const {
      init: { workspace }
    } = await createTestWorkspace();
    const ids = ["DESKTOP-RUN-0001", "DESKTOP-RUN-0002"];
    const first = pendingTransitionPath(workspace, ids[0]!);
    const next = pendingTransitionPath(workspace, ids[1]!);
    await mkdir(dirname(first), { recursive: true });
    await mkdir(dirname(next), { recursive: true });
    await writeFile(first, "{");
    const read = json.readJsonFile;
    const spy = vi.spyOn(json, "readJsonFile").mockImplementation(async <T>(path: string) => {
      if (path === first) await writeFile(next, "{");
      return read<T>(path);
    });
    try {
      const issues = await inspectPendingTransitionsForWorkspace(workspace, async () => ids);
      expect(issues.map((issue) => issue.runId)).toEqual(ids);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    false,
    true
  ])("finishes concurrent public summary and start with a pending intent (session=%s)", async (withSession) => {
    const result = await observeAutoRunStorageLockOrder(withSession);
    expect(result.recoveryDone).toBe(true);
    expect(result.startDone).toBe(true);
    expect(result.recoveryError).toBeNull();
    if (result.startError !== null) {
      expect(result.startError).toContain("another Auto Run is active");
    }
    expect(result.startPendingReads).toBeGreaterThan(0);
  });
});
