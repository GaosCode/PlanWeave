import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ProjectWorkspaceValue } from "../../renderer/ProjectWorkspaceProvider";
import {
  deferred,
  layout,
  project,
  projectDiagnostics,
  projectSnapshot
} from "./desktopProjectFixtures";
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
    it.each([
      "success",
      "diagnostic",
      "rejection"
    ] as const)("keeps the current redo error after a late undo command %s", async (outcome) => {
      const ui = await mountHistory();
      const previous = deferred<{ ok: boolean; diagnostics?: { message: string }[] }>();
      bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockReturnValue(previous.promise);
      bridges.desktop.target.redoPlanGraphCommand = vi
        .fn()
        .mockRejectedValue(new Error("current redo"));
      const overview = vi.fn().mockResolvedValue(source);
      bridges.desktop.target.getProjectOverview = overview;
      const undo = ui.current().graphWorkspace.handleUndoGraph();
      await act(async () => {
        await ui.current().graphWorkspace.handleRedoGraph();
      });
      await act(async () => {
        if (outcome === "rejection") previous.reject(new Error("obsolete undo"));
        else if (outcome === "diagnostic")
          previous.resolve({ ok: false, diagnostics: [{ message: "obsolete undo" }] });
        else previous.resolve({ ok: true });
        await undo;
      });
      expect(overview).not.toHaveBeenCalled();
      expect(ui.error).toHaveBeenLastCalledWith("current redo");
    });

    it.each([
      "resolve",
      "reject"
    ] as const)("ignores a late undo overview after redo (%s)", async (outcome) => {
      const ui = await mountHistory(true);
      const undo = vi.fn().mockResolvedValue({ ok: true });
      const redo = vi.fn().mockResolvedValue({ ok: true });
      const previous = deferred<typeof source>();
      const overview = vi.fn().mockReturnValueOnce(previous.promise).mockResolvedValue(source);
      bridges.desktop.target.undoPlanGraphCommand = undo;
      bridges.desktop.target.redoPlanGraphCommand = redo;
      bridges.desktop.target.getProjectOverview = overview;
      const prompt = await screen.findByRole("textbox", { name: "T-ALPHA prompt" });
      fireEvent.keyDown(prompt, { key: "z", ctrlKey: true });
      await waitFor(() => expect(overview).toHaveBeenCalledTimes(1));
      ui.snapshot.mockClear();
      fireEvent.keyDown(prompt, { key: "z", ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(ui.snapshot).toHaveBeenCalledOnce());
      expect(undo).toHaveBeenCalledOnce();
      expect(redo).toHaveBeenCalledOnce();
      ui.error.mockClear();
      await act(async () => {
        if (outcome === "resolve") previous.resolve(restored);
        else previous.reject(new Error("old overview"));
      });
      expect(ui.current().shell.selectedProject?.projectId).toBe(source.projectId);
      expect(ui.current().shell.selectedCanvasId).toBe(source.activeCanvasId);
      expect(ui.snapshot).toHaveBeenCalledOnce();
      expect(ui.error).not.toHaveBeenCalled();
    });

    it.each([
      "refresh",
      "open"
    ] as const)("retires the undo %s when the next redo fails", async (stage) => {
      const ui = await mountHistory();
      const oldSnapshot = deferred<ReturnType<typeof projectSnapshot>>();
      ui.snapshot.mockClear().mockReturnValueOnce(oldSnapshot.promise);
      bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockResolvedValue({ ok: true });
      bridges.desktop.target.getProjectOverview = vi
        .fn()
        .mockResolvedValue(stage === "open" ? restored : source);
      bridges.desktop.target.redoPlanGraphCommand = vi
        .fn()
        .mockRejectedValue(new Error("current redo"));
      let undo!: Promise<void>;
      await act(async () => {
        undo = ui.current().graphWorkspace.handleUndoGraph();
      });
      expect(ui.snapshot).toHaveBeenCalledOnce();
      await act(async () => {
        await ui.current().graphWorkspace.handleRedoGraph();
      });
      expect(ui.error).toHaveBeenLastCalledWith("current redo");
      await act(async () => {
        oldSnapshot.resolve(
          projectSnapshot({
            errors: ["obsolete snapshot"],
            diagnostics: [{ code: "history", message: "obsolete snapshot" }]
          })
        );
        await undo;
      });
      expect(ui.error).not.toHaveBeenCalledWith("obsolete snapshot");
      expect(ui.error).toHaveBeenLastCalledWith("current redo");
      expect(ui.current().graphWorkspace.graph?.projectId).toBe(source.projectId);
      expect(ui.current().shell.projectLoading).toBe(false);
    });

    it.each([
      "stay",
      "leave"
    ] as const)("maintains the selected canvas file watch during overlapping history (%s)", async (route) => {
      const ui = await mountHistory();
      const refresh = deferred<void>();
      const watch = vi.fn().mockResolvedValue(undefined);
      const unwatch = vi.fn().mockResolvedValue(undefined);
      const files = vi.fn().mockReturnValueOnce(refresh.promise).mockResolvedValue(undefined);
      bridges.desktop.target.watchPackageFiles = watch;
      bridges.desktop.target.unwatchPackageFiles = unwatch;
      bridges.desktop.target.refreshPackageFileChanges = files;
      bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockResolvedValue({ ok: true });
      bridges.desktop.target.getProjectOverview = vi.fn().mockResolvedValue(restored);
      let first!: Promise<void>;
      await act(async () => {
        first = ui.current().graphWorkspace.handleUndoGraph();
      });
      expect(ui.current().shell.selectedCanvasId).toBe("default");
      expect(files).toHaveBeenCalledOnce();
      if (route === "stay") {
        await act(async () => {
          await ui.current().graphWorkspace.handleUndoGraph();
        });
      } else {
        await act(async () => {
          await ui.current().shell.loadProject(other, other.activeCanvasId);
        });
      }
      await act(async () => {
        refresh.resolve();
        await first;
      });
      const current = route === "stay" ? restored : other;
      expect(ui.current().shell.selectedCanvasId).toBe(current.activeCanvasId);
      expect(ui.current().shell.projectLoading).toBe(false);
      expect(watch.mock.calls.map(([ref]) => [ref.projectRoot, ref.canvasId])).toEqual([
        [current.rootPath, current.activeCanvasId]
      ]);
      expect(unwatch).not.toHaveBeenCalledWith(watch.mock.calls[0]![0]);
    });

    it.each([
      "current",
      "superseded"
    ] as const)("publishes diagnostics only for a current history refresh (%s)", async (owner) => {
      const ui = await mountHistory();
      const oldDiagnostics = deferred<ReturnType<typeof projectDiagnostics>>();
      const diagnostics = vi.fn().mockReturnValueOnce(oldDiagnostics.promise);
      bridges.desktop.target.getDesktopGraphDiagnostics = diagnostics;
      bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockResolvedValue({ ok: true });
      bridges.desktop.target.getProjectOverview = vi.fn().mockResolvedValue(source);
      const next = deferred<never>();
      bridges.desktop.target.redoPlanGraphCommand = vi.fn().mockReturnValue(next.promise);
      let undo!: Promise<void>;
      await act(async () => {
        undo = ui.current().graphWorkspace.handleUndoGraph();
      });
      expect(diagnostics).toHaveBeenCalledOnce();
      const redo = owner === "superseded" ? ui.current().graphWorkspace.handleRedoGraph() : null;
      await act(async () => {
        oldDiagnostics.resolve(
          projectDiagnostics([
            {
              source: "graph_quality",
              severity: "warning",
              code: "old_history",
              message: "obsolete diagnostics"
            }
          ])
        );
        await undo;
      });
      expect(
        ui.current().fileSync.projectDiagnostics.some((issue) => issue.code === "old_history")
      ).toBe(owner === "current");
      if (!redo) return;
      await act(async () => {
        next.reject(new Error("latest redo"));
        await redo;
      });
      expect(ui.error).toHaveBeenLastCalledWith("latest redo");
    });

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
