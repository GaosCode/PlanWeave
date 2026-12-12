import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { deferred, projectSnapshot, successfulFileSync } from "./desktopProjectFixtures";
import { bridges } from "./projectWorkspaceProviderHarness";
import { mountHistory, other, restored, source } from "./projectWorkspaceHistoryFixture";

export function registerHistoryBoundaryTests() {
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
    const overview = vi.fn().mockResolvedValue(restored);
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
    expect(ui.current().shell.selectedCanvasId).toBe(
      outcome === "success" ? restored.activeCanvasId : source.activeCanvasId
    );
    expect(overview).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
    expect(ui.error).toHaveBeenLastCalledWith("current redo");
  });

  describe.each(["undo", "redo"] as const)("consecutive %s shortcuts", (direction) => {
    it.each([
      "diagnostic",
      "rejection",
      "success"
    ] as const)("reflects the committed history when the second command returns %s", async (outcome) => {
      const ui = await mountHistory(true);
      const earlier = deferred<typeof source>();
      const message = `No command to ${direction}.`;
      const run = vi.fn().mockResolvedValueOnce({ ok: true });
      if (outcome === "rejection") run.mockRejectedValueOnce(new Error(message));
      else if (outcome === "diagnostic")
        run.mockResolvedValueOnce({ ok: false, diagnostics: [{ message }] });
      else run.mockResolvedValueOnce({ ok: true });
      const lastCanvas = outcome === "success" ? source : restored;
      const overview = vi.fn().mockReturnValueOnce(earlier.promise).mockResolvedValue(lastCanvas);
      bridges.desktop.target.getProjectOverview = overview;
      bridges.desktop.target[
        direction === "undo" ? "undoPlanGraphCommand" : "redoPlanGraphCommand"
      ] = run;
      const input = await screen.findByRole("textbox", { name: "T-ALPHA prompt" });
      const shortcut = () =>
        fireEvent.keyDown(input, { key: "z", ctrlKey: true, shiftKey: direction === "redo" });
      shortcut();
      await waitFor(() => expect(overview).toHaveBeenCalledOnce());
      ui.snapshot.mockClear();
      shortcut();
      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      await act(async () => earlier.resolve(restored));
      await waitFor(() =>
        expect(ui.current().shell.selectedCanvasId).toBe(lastCanvas.activeCanvasId)
      );
      expect(ui.snapshot).toHaveBeenCalledWith(
        {
          expectedIdentity: projectInstanceIdentity(source),
          projectRoot: source.rootPath,
          canvasId: lastCanvas.activeCanvasId
        },
        projectInstanceIdentity(source)
      );
      if (outcome !== "success") expect(ui.error).toHaveBeenLastCalledWith(message);
    });
  });

  it.each([
    "A to B",
    "A to B to A",
    "unmount"
  ] as const)("retires a committed response still in transit after a newer rejection and %s", async (route) => {
    const ui = await mountHistory();
    const response = deferred<{ ok: boolean }>();
    const overview = vi.fn().mockResolvedValue(restored);
    bridges.desktop.target.getProjectOverview = overview;
    bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockReturnValue(response.promise);
    bridges.desktop.target.redoPlanGraphCommand = vi.fn().mockRejectedValue(new Error("last redo"));
    const first = ui.current().graphWorkspace.handleUndoGraph();
    await act(async () => {
      await ui.current().graphWorkspace.handleRedoGraph();
    });
    expect(ui.error).toHaveBeenLastCalledWith("last redo");
    if (route === "unmount") ui.unmount();
    else {
      await act(async () => {
        await ui.current().shell.loadProject(other, other.activeCanvasId);
      });
      if (route === "A to B to A")
        await act(async () => {
          await ui.current().shell.loadProject(source, source.activeCanvasId);
        });
    }
    ui.error.mockClear();
    overview.mockClear().mockResolvedValue(source);
    await act(async () => {
      response.resolve({ ok: true });
      await first;
    });
    expect(overview).toHaveBeenCalledTimes(route === "A to B to A" ? 1 : 0);
    expect(ui.error).not.toHaveBeenCalled();
  });

  it("publishes a newer history failure while the interrupted canvas load is still waiting", async () => {
    const ui = await mountHistory();
    const firstRead = deferred<ReturnType<typeof projectSnapshot>>();
    const secondRead = deferred<ReturnType<typeof projectSnapshot>>();
    ui.snapshot.mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(secondRead.promise);
    bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockResolvedValue({ ok: true });
    bridges.desktop.target.getProjectOverview = vi.fn().mockResolvedValue(restored);
    bridges.desktop.target.redoPlanGraphCommand = vi
      .fn()
      .mockRejectedValue(new Error("current redo"));
    const first = ui.current().graphWorkspace.handleUndoGraph();
    await waitFor(() =>
      expect(ui.snapshot).toHaveBeenCalledWith(
        {
          expectedIdentity: projectInstanceIdentity(source),
          projectRoot: source.rootPath,
          canvasId: "default"
        },
        projectInstanceIdentity(source)
      )
    );
    expect(ui.current().shell.selectedCanvasId).toBe(source.activeCanvasId);
    const second = ui.current().graphWorkspace.handleRedoGraph();
    await waitFor(() => expect(ui.error).toHaveBeenCalledWith("current redo"));
    await act(async () => {
      firstRead.resolve(projectSnapshot());
      secondRead.resolve(projectSnapshot());
      await Promise.all([first, second]);
    });
    expect(ui.current().shell.projectLoading).toBe(false);
    expect(ui.error).toHaveBeenLastCalledWith("current redo");
  });

  it.each([
    "stay",
    "another project",
    "return",
    "unmount"
  ] as const)("keeps only the selected registration after a failed overview and %s", async (route) => {
    const ui = await mountHistory();
    const response = deferred<{ ok: boolean; diagnostics: { message: string }[] }>();
    const pendingFiles = deferred<typeof successfulFileSync>();
    const files = vi.fn().mockReturnValue(pendingFiles.promise);
    const watch = vi.fn().mockResolvedValue(undefined);
    bridges.desktop.target.refreshPackageFileChanges = files;
    bridges.desktop.target.watchPackageFiles = watch;
    bridges.desktop.target.undoPlanGraphCommand = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockReturnValueOnce(response.promise);
    bridges.desktop.target.getProjectOverview = vi
      .fn()
      .mockResolvedValueOnce(restored)
      .mockRejectedValueOnce(new Error("overview unavailable"));
    const first = ui.current().graphWorkspace.handleUndoGraph();
    await waitFor(() => expect(files).toHaveBeenCalledOnce());
    const second = ui.current().graphWorkspace.handleUndoGraph();
    await waitFor(() => expect(files).toHaveBeenCalledTimes(2));
    await act(async () => {
      response.resolve({ ok: false, diagnostics: [{ message: "history empty" }] });
      await second;
    });
    expect(ui.error).toHaveBeenLastCalledWith("history empty\noverview unavailable");
    files.mockResolvedValue(successfulFileSync);
    if (route === "unmount") ui.unmount();
    else if (route !== "stay") {
      await act(async () => {
        await ui.current().shell.loadProject(other, other.activeCanvasId);
      });
      if (route === "return") {
        await act(async () => {
          await ui.current().shell.loadProject(restored, restored.activeCanvasId);
        });
      }
    }
    const registrations = watch.mock.calls.length;
    ui.error.mockClear();
    await act(async () => {
      if (route === "stay") pendingFiles.resolve(successfulFileSync);
      else pendingFiles.reject(new Error("retired file refresh"));
      await first;
    });
    if (route === "stay") {
      expect(watch).toHaveBeenCalledOnce();
      expect(watch).toHaveBeenCalledWith(
        expect.objectContaining({
          projectRoot: source.rootPath,
          canvasId: "default",
          registrationId: expect.any(String)
        })
      );
      expect(ui.current().shell.projectLoading).toBe(false);
    } else {
      expect(watch).toHaveBeenCalledTimes(registrations);
      expect(ui.error).not.toHaveBeenCalled();
    }
  });

  it("keeps the command and overview diagnostics when the still-selected opening also fails", async () => {
    const ui = await mountHistory();
    const initial = deferred<void>();
    const takeover = deferred<void>();
    const response = deferred<never>();
    const files = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(takeover.promise);
    bridges.desktop.target.refreshPackageFileChanges = files;
    bridges.desktop.target.undoPlanGraphCommand = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockReturnValueOnce(response.promise);
    bridges.desktop.target.getProjectOverview = vi
      .fn()
      .mockResolvedValueOnce(restored)
      .mockRejectedValueOnce(new Error("latest overview"));
    const first = ui.current().graphWorkspace.handleUndoGraph();
    await waitFor(() => expect(files).toHaveBeenCalledOnce());
    const second = ui.current().graphWorkspace.handleUndoGraph();
    await waitFor(() => expect(files).toHaveBeenCalledTimes(2));
    await act(async () => {
      response.reject(new Error("latest undo"));
      await second;
    });
    await act(async () => {
      takeover.reject(new Error("selected file refresh"));
      initial.reject(new Error("retired file refresh"));
      await first;
    });
    expect(ui.error).toHaveBeenLastCalledWith(
      "latest undo\nlatest overview\nselected file refresh"
    );
    expect(ui.error).not.toHaveBeenCalledWith(expect.stringContaining("retired file refresh"));
  });

  it("keeps the selected registration when a late commit triggers another overview which fails", async () => {
    const ui = await mountHistory();
    const unwatch = vi.fn().mockResolvedValue(undefined);
    bridges.desktop.target.unwatchPackageFiles = unwatch;
    const pending = deferred<{ ok: boolean }>();
    const pendingFiles = deferred<typeof successfulFileSync>();
    const files = vi.fn().mockReturnValueOnce(pendingFiles.promise);
    const watch = vi.fn().mockResolvedValue(undefined);
    bridges.desktop.target.watchPackageFiles = watch;
    bridges.desktop.target.refreshPackageFileChanges = files;
    bridges.desktop.target.undoPlanGraphCommand = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true });
    bridges.desktop.target.getProjectOverview = vi
      .fn()
      .mockResolvedValueOnce(restored)
      .mockRejectedValueOnce(new Error("overview after late commit"));
    const first = ui.current().graphWorkspace.handleUndoGraph();
    const second = ui.current().graphWorkspace.handleUndoGraph();
    await waitFor(() => expect(files).toHaveBeenCalledOnce());
    await act(async () => {
      pending.resolve({ ok: true });
      await first;
    });
    await act(async () => {
      pendingFiles.resolve(successfulFileSync);
      await second;
    });
    expect(ui.current().shell.selectedCanvasId).toBe(source.activeCanvasId);
    expect(ui.current().graphWorkspace.graph?.projectId).toBe(source.projectId);
    expect(unwatch).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenLastCalledWith("overview after late commit");
  });

  it("rejects the retired registration while the replacement snapshot is still pending", async () => {
    const ui = await mountHistory();
    const oldFiles = deferred<void>();
    const latestSnapshot = deferred<ReturnType<typeof projectSnapshot>>();
    const files = vi
      .fn()
      .mockReturnValueOnce(oldFiles.promise)
      .mockReturnValueOnce(oldFiles.promise)
      .mockResolvedValue(successfulFileSync);
    const watch = vi.fn().mockResolvedValue(undefined);
    const response = deferred<{ ok: boolean }>();
    bridges.desktop.target.refreshPackageFileChanges = files;
    bridges.desktop.target.watchPackageFiles = watch;
    bridges.desktop.target.undoPlanGraphCommand = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockReturnValueOnce(response.promise);
    bridges.desktop.target.getProjectOverview = vi
      .fn()
      .mockResolvedValueOnce(restored)
      .mockResolvedValueOnce(source);
    const first = ui.current().graphWorkspace.handleUndoGraph();
    await waitFor(() => expect(files).toHaveBeenCalledOnce());
    const second = ui.current().graphWorkspace.handleUndoGraph();
    await waitFor(() => expect(files).toHaveBeenCalledTimes(2));
    ui.snapshot.mockClear().mockReturnValueOnce(latestSnapshot.promise);
    await act(async () => {
      response.resolve({ ok: true });
    });
    await waitFor(() =>
      expect(ui.snapshot).toHaveBeenCalledWith(
        {
          expectedIdentity: projectInstanceIdentity(source),
          projectRoot: source.rootPath,
          canvasId: source.activeCanvasId
        },
        projectInstanceIdentity(source)
      )
    );
    await act(async () => {
      oldFiles.reject(new Error("obsolete registration"));
      await first;
    });
    expect(ui.error).not.toHaveBeenCalledWith(expect.stringContaining("obsolete registration"));
    expect(watch).not.toHaveBeenCalled();
    await act(async () => {
      latestSnapshot.resolve(projectSnapshot());
      await second;
    });
    expect(watch).toHaveBeenCalledOnce();
    expect(watch).toHaveBeenCalledWith(
      expect.objectContaining({ canvasId: source.activeCanvasId })
    );
  });

  it("synchronizes a failed command with a commit receipt and reports both the command and snapshot errors", async () => {
    const ui = await mountHistory();
    bridges.desktop.target.undoPlanGraphCommand = vi.fn().mockResolvedValue({
      ok: false,
      committed: { graphVersion: "saved" },
      diagnostics: [{ message: "post-commit failure" }]
    });
    bridges.desktop.target.getProjectOverview = vi.fn().mockResolvedValue(restored);
    ui.snapshot.mockRejectedValueOnce(new Error("snapshot unavailable"));
    await act(async () => {
      await ui.current().graphWorkspace.handleUndoGraph();
    });
    expect(ui.current().shell.selectedCanvasId).toBe(source.activeCanvasId);
    expect(ui.current().graphWorkspace.graph?.projectId).toBe(source.projectId);
    expect(ui.error).toHaveBeenLastCalledWith("post-commit failure\nsnapshot unavailable");
  });
}
