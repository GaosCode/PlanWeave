import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ProjectWorkspaceValue } from "../../renderer/ProjectWorkspaceProvider";
import { deferred, layout, project, projectSnapshot } from "./desktopProjectFixtures";
import {
  bridges,
  cachedProjection,
  locator,
  ProviderHarness,
  workspaceSettings
} from "./projectWorkspaceProviderHarness";

const defaultCanvas = { ...project.taskCanvases[0]!, canvasId: "default" };
const source = { ...project, taskCanvases: [defaultCanvas, ...project.taskCanvases] };
const restored = { ...source, activeCanvasId: "default" };
const other = {
  ...project,
  projectId: "P-002",
  rootPath: "/tmp/other",
  workspaceRoot: "/tmp/other"
};

async function mountHistory(showGraph = false) {
  let current!: ProjectWorkspaceValue;
  const error = vi.fn();
  bridges.desktop.target.listProjects = vi.fn().mockResolvedValue([source, other]);
  const snapshot = vi.fn().mockResolvedValue(projectSnapshot());
  bridges.desktop.target.getDesktopProjectSnapshot = snapshot;
  const mounted = render(
    <ProviderHarness
      initialSettings={{ ...workspaceSettings(), lastOpenedWorkspaceLocator: null }}
      onValue={(value) => {
        current = value;
      }}
      onSettings={vi.fn()}
      onError={error}
      showGraph={showGraph}
    />
  );
  await waitFor(() => expect(current.graphWorkspace.nodes.length).toBeGreaterThan(0));
  return { current: () => current, error, snapshot, unmount: mounted.unmount };
}

const delays = [
  "command success",
  "command diagnostic",
  "command rejection",
  "overview success",
  "overview for same canvas",
  "overview rejection"
] as const;

export function registerProjectWorkspaceHistoryTests() {
  describe("project selection during graph history", () => {
    describe.each(["A to B", "A to B to A"] as const)("%s", (route) => {
      it.each(delays)("discards late %s", async (delay) => {
        const ui = await mountHistory();
        const command = deferred<{ ok: boolean; diagnostics?: { message: string }[] }>();
        const overview = deferred<typeof source>();
        const run = vi.fn().mockReturnValue(command.promise);
        const getOverview = vi.fn().mockReturnValue(overview.promise);
        const undo = route === "A to B";
        bridges.desktop.target[undo ? "undoPlanGraphCommand" : "redoPlanGraphCommand"] = run;
        bridges.desktop.target.getProjectOverview = getOverview;
        const operation = undo
          ? ui.current().graphWorkspace.handleUndoGraph()
          : ui.current().graphWorkspace.handleRedoGraph();
        expect(run).toHaveBeenCalledWith({
          projectRoot: source.rootPath,
          canvasId: source.activeCanvasId
        });
        const pendingOverview = delay.startsWith("overview");
        if (pendingOverview) {
          command.resolve({ ok: true });
          await waitFor(() => expect(getOverview).toHaveBeenCalledWith(source.rootPath));
        }
        await act(async () => {
          await ui.current().shell.loadProject(other, other.activeCanvasId);
        });
        expect(ui.current().shell.selectedProject?.projectId).toBe(other.projectId);
        if (!undo) {
          await act(async () => {
            await ui.current().shell.loadProject(source, source.activeCanvasId);
          });
        }
        const selected = undo ? other : source;
        const selectedCanvas = ui.current().shell.selectedCanvasId;
        ui.snapshot.mockClear();
        ui.error.mockClear();
        await act(async () => {
          if (delay === "command rejection") command.reject(new Error("late-command"));
          else if (delay === "command diagnostic")
            command.resolve({ ok: false, diagnostics: [{ message: "late-diagnostic" }] });
          else if (delay === "overview rejection") overview.reject(new Error("late-overview"));
          else {
            command.resolve({ ok: true });
            overview.resolve(delay === "overview for same canvas" ? source : restored);
          }
          await operation;
        });
        expect(ui.current().shell.selectedProject?.projectId).toBe(selected.projectId);
        expect(ui.current().shell.selectedCanvasId).toBe(selectedCanvas);
        expect(ui.snapshot).not.toHaveBeenCalled();
        expect(ui.error).not.toHaveBeenCalled();
        expect(getOverview).toHaveBeenCalledTimes(pendingOverview ? 1 : 0);
      });
    });

    it.each([
      "unmount",
      "Workspace"
    ] as const)("discards a pending redo rejection after %s", async (route) => {
      const ui = await mountHistory();
      const command = deferred<never>();
      bridges.desktop.target.redoPlanGraphCommand = vi.fn().mockReturnValue(command.promise);
      const operation = ui.current().graphWorkspace.handleRedoGraph();
      if (route === "unmount") ui.unmount();
      else {
        bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn().mockResolvedValue({
          locator,
          status: "accepted",
          authorityMode: "offline_cache_readonly",
          readOnly: true,
          cachedAt: "2026-08-22T00:00:00.000Z",
          conflict: null,
          rejectCode: null,
          replica: cachedProjection()
        });
        act(() => ui.current().shell.openWorkspaceCanvasLocator(locator));
        expect(ui.current().shell.selectedProject).toBeNull();
      }
      ui.error.mockClear();
      await act(async () => {
        command.reject(new Error("retired IPC error"));
        await operation;
      });
      expect(ui.error).not.toHaveBeenCalledWith("retired IPC error");
    });

    it("opens the default canvas restored by undo without recording a new selection", async () => {
      const ui = await mountHistory();
      bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockResolvedValue({ ok: true });
      bridges.desktop.target.getProjectOverview = vi.fn().mockResolvedValue(restored);
      const recordSelection = vi.fn();
      bridges.desktop.target.selectTaskCanvas = recordSelection;
      ui.snapshot.mockClear();
      await act(async () => {
        await ui.current().graphWorkspace.handleUndoGraph();
      });
      expect(ui.current().shell.selectedProject?.projectId).toBe(source.projectId);
      expect(ui.current().shell.selectedCanvasId).toBe("default");
      expect(ui.current().graphWorkspace.graph).toBeTruthy();
      expect(ui.snapshot).toHaveBeenCalledWith({
        projectRoot: source.rootPath,
        canvasId: "default"
      });
      expect(recordSelection).not.toHaveBeenCalled();
    });

    it.each([
      "same canvas",
      "restored canvas"
    ] as const)("retires a pending %s history snapshot after project switching", async (target) => {
      const ui = await mountHistory();
      const read = deferred<ReturnType<typeof projectSnapshot>>();
      bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockResolvedValue({ ok: true });
      const next = target === "same canvas" ? source : restored;
      bridges.desktop.target.getProjectOverview = vi.fn().mockResolvedValue(next);
      ui.snapshot.mockClear().mockReturnValueOnce(read.promise);
      let operation!: Promise<void>;
      await act(async () => {
        operation = ui.current().graphWorkspace.handleUndoGraph();
      });
      expect(ui.snapshot).toHaveBeenCalledWith({
        projectRoot: source.rootPath,
        canvasId: next.activeCanvasId
      });
      await act(async () => {
        await ui.current().shell.loadProject(other, other.activeCanvasId);
      });
      ui.error.mockClear();
      await act(async () => {
        read.reject(new Error("late-snapshot"));
        await operation;
      });
      expect(ui.current().shell.selectedProject?.projectId).toBe(other.projectId);
      expect(ui.error).not.toHaveBeenCalled();
    });

    it.each([
      "undo",
      "redo"
    ])("updates the node position from a same-canvas prompt %s shortcut", async (action) => {
      const ui = await mountHistory(true);
      const run = vi.fn().mockResolvedValue({ ok: true });
      bridges.desktop.target[action === "undo" ? "undoPlanGraphCommand" : "redoPlanGraphCommand"] =
        run;
      bridges.desktop.target.getProjectOverview = vi.fn().mockResolvedValue(source);
      const task = "T-ALPHA";
      const position = { x: 567, y: 891 };
      ui.snapshot.mockResolvedValue(
        projectSnapshot({ layout: { ...layout, nodes: [{ nodeId: task, ...position }] } })
      );
      const readPosition = () =>
        ui.current().graphWorkspace.nodes.find((node) => node.id === task)?.position;
      expect(readPosition()).not.toEqual(position);
      fireEvent.keyDown(await screen.findByRole("textbox", { name: task + " prompt" }), {
        key: "z",
        ctrlKey: true,
        shiftKey: action === "redo"
      });
      await waitFor(() => expect(readPosition()).toEqual(position));
      expect(run).toHaveBeenCalledOnce();
      expect(ui.current().shell.selectedCanvasId).toBe(source.activeCanvasId);
    });

    it.each([
      "diagnostic",
      "command",
      "overview",
      "refresh"
    ] as const)("publishes the current selection's %s error", async (stage) => {
      const ui = await mountHistory();
      const failure = "current-" + stage;
      const success = { ok: true };
      bridges.desktop.target.undoPlanGraphCommand =
        stage === "command"
          ? vi.fn().mockRejectedValue(new Error(failure))
          : vi
              .fn()
              .mockResolvedValue(
                stage === "diagnostic"
                  ? { ok: false, diagnostics: [{ message: failure }] }
                  : success
              );
      bridges.desktop.target.getProjectOverview =
        stage === "overview"
          ? vi.fn().mockRejectedValue(new Error(failure))
          : vi.fn().mockResolvedValue(source);
      if (stage === "refresh") ui.snapshot.mockRejectedValue(new Error(failure));
      await act(async () => {
        await ui.current().graphWorkspace.handleUndoGraph();
      });
      expect(ui.error).toHaveBeenCalledWith(failure);
    });
  });
}
