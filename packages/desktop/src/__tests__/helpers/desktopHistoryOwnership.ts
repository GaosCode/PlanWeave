import { act } from "@testing-library/react";
import type { DesktopBridgeApi } from "@planweave-ai/runtime";
import { describe, expect, it, vi } from "vitest";
import { deferred, project } from "./desktopProjectFixtures";
import { expectScope, harness, otherProject } from "./desktopCanvasSelectionHarness";

const owner = { ...project, workspaceDirectoryIdentity: { dev: 1, ino: 4, birthtimeMs: 1 } };
const copy = { ...owner, workspaceDirectoryIdentity: { dev: 1, ino: 5, birthtimeMs: 1 } };
const committed = { ok: true, diagnostics: [], affectedTasks: [] };

export function registerDesktopHistoryOwnershipTests() {
  describe("history instance ownership", () => {
    it("ignores a history callback retained by the previous selection", async () => {
      const h = await harness();
      const previous = h.result.current.local.handleUndoGraph;
      await act(async () =>
        h.result.current.session.openProject(otherProject(), "canvas-main", {
          recordCanvasSelection: false
        })
      );
      vi.mocked(h.bridge.undoPlanGraphCommand).mockResolvedValueOnce(committed);
      vi.mocked(h.bridge.getProjectOverview).mockResolvedValueOnce({
        ...project,
        activeCanvasId: "default"
      });
      await act(async () => previous());
      expect(h.bridge.undoPlanGraphCommand).not.toHaveBeenCalled();
      expectScope(h, otherProject(), "canvas-main");
    });
    it("keeps a late commit for the original instead of consuming it on the restored copy", async () => {
      const h = await harness();
      const open = (target: typeof project) =>
        act(async () =>
          h.result.current.session.openProject(target, "canvas-main", {
            recordCanvasSelection: false
          })
        );
      await open(owner);
      const response = deferred<Awaited<ReturnType<DesktopBridgeApi["undoPlanGraphCommand"]>>>();
      vi.mocked(h.bridge.undoPlanGraphCommand).mockReturnValueOnce(response.promise);
      const undo = h.result.current.local.handleUndoGraph();
      await open(otherProject());
      await open(copy);
      const overview = vi
        .mocked(h.bridge.getProjectOverview)
        .mockClear()
        .mockResolvedValue({ ...copy, activeCanvasId: "default" });
      const watch = vi.mocked(h.bridge.watchPackageFiles).mockClear();
      await act(async () => {
        response.resolve(committed);
        await undo;
      });
      expect(overview).not.toHaveBeenCalled();
      expect(watch).not.toHaveBeenCalled();
      expectScope(h, copy, "canvas-main");
      overview.mockResolvedValue({ ...owner, activeCanvasId: "default" });
      await open(owner);
      expect(overview).toHaveBeenCalledOnce();
      expectScope(h, owner, "default");
      expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
    });
    it("rejects an overview from a different physical workspace before opening its graph", async () => {
      const h = await harness();
      await act(async () =>
        h.result.current.session.openProject(owner, "canvas-main", { recordCanvasSelection: false })
      );
      vi.mocked(h.bridge.undoPlanGraphCommand).mockResolvedValueOnce(committed);
      vi.mocked(h.bridge.getProjectOverview).mockResolvedValueOnce({
        ...copy,
        activeCanvasId: "default"
      });
      const watch = vi.mocked(h.bridge.watchPackageFiles).mockClear();
      const read = vi.mocked(h.bridge.getDesktopProjectSnapshot).mockClear();
      await act(async () => h.result.current.local.handleUndoGraph());
      expect(read).not.toHaveBeenCalled();
      expect(watch).not.toHaveBeenCalled();
      expectScope(h, owner, "canvas-main");
      expect(h.result.current.error).toMatch(/changed/);
    });
    it.each([
      "map success",
      "map failure",
      "selection timeout"
    ])("keeps a newer refresh error after %s", async (stage) => {
      const h = await harness();
      const gate = deferred<string>();
      const selection = stage === "selection timeout";
      if (selection) vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(gate.promise);
      else vi.mocked(h.bridge.getActiveTaskCanvasId).mockReturnValueOnce(gate.promise);
      let navigation!: Promise<void>;
      act(() => {
        navigation = h.result.current.local.openLocalProject(
          project,
          selection ? "other" : undefined
        );
      });
      vi.mocked(h.bridge.listProjects).mockRejectedValueOnce(new Error("newer refresh error"));
      await act(async () => h.result.current.state.refreshProjects());
      expect(h.result.current.error).toBe("newer refresh error");
      await act(async () => {
        if (stage === "map success") gate.resolve("canvas-main");
        else gate.reject(new Error("late error"));
        await navigation;
      });
      expectScope(h, project, "canvas-main");
      expect(h.result.current.error).toBe("newer refresh error");
    });
    it.each([
      "success",
      "failure",
      "rejection"
    ])("keeps a newer refresh error after history %s", async (outcome) => {
      const h = await harness();
      const response = deferred<Awaited<ReturnType<DesktopBridgeApi["undoPlanGraphCommand"]>>>();
      vi.mocked(h.bridge.undoPlanGraphCommand).mockReturnValueOnce(response.promise);
      vi.mocked(h.bridge.getProjectOverview).mockResolvedValueOnce({
        ...project,
        activeCanvasId: "default"
      });
      const undo = h.result.current.local.handleUndoGraph();
      vi.mocked(h.bridge.listProjects).mockRejectedValueOnce(new Error("newer refresh error"));
      await act(async () => h.result.current.state.refreshProjects());
      expect(h.result.current.error).toBe("newer refresh error");
      await act(async () => {
        if (outcome === "success") response.resolve(committed);
        else if (outcome === "rejection") response.reject(new Error("old rejection"));
        else
          response.resolve({
            ...committed,
            ok: false,
            diagnostics: [{ code: "history_empty", message: "old failure" }]
          });
        await undo;
      });
      expect(h.result.current.error).toBe("newer refresh error");
      expectScope(h, project, outcome === "success" ? "default" : "canvas-main");
    });
  });
}
