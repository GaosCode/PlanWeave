import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { DesktopPackageFileChangeEvent, DesktopProjectSummary } from "@planweave-ai/runtime";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { deferred, projectSnapshot } from "./desktopProjectFixtures";
import { graph } from "./graphFixtures";
import {
  initialProject,
  openRename,
  RenameSidebar,
  secondProject,
  thirdProject
} from "./sidebarRenameHarness";
import type { RenameBridgeState } from "./sidebarRenameScenarios";

const managed: DesktopProjectSummary = {
  ...initialProject,
  kind: "managed",
  sourceRoot: null,
  rootPath: "/tmp/sidebar-rename-test/projects/P-001",
  workspaceRoot: "/tmp/sidebar-rename-test/projects/P-001",
  managedDirectoryIdentity: { dev: 1, ino: 11, birthtimeMs: 123 }
};
const moved = {
  ...managed,
  projectId: "managed-moved",
  name: "Managed moved",
  rootPath: "/tmp/sidebar-rename-test/projects/managed-moved",
  workspaceRoot: "/tmp/sidebar-rename-test/projects/managed-moved"
};
const bError = "Cannot read B's active task canvas: invalid JSON";
const activeReadError = "Invalid active canvas metadata in moved A";

export function sidebarManagedRenameCanvasScenarios(bridgeState: RenameBridgeState) {
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  it.each([
    { scenario: "old canvas read", refreshBeforeReceipt: false },
    { scenario: "old canvas read", refreshBeforeReceipt: true },
    { scenario: "old canvas read rejects", refreshBeforeReceipt: true },
    { scenario: "failed canvas read", refreshBeforeReceipt: false },
    { scenario: "failed canvas read", refreshBeforeReceipt: true },
    { scenario: "failed canvas read while A remains selected", refreshBeforeReceipt: false },
    {
      scenario: "failed canvas read after A returns to its original directory",
      refreshBeforeReceipt: true
    },
    { scenario: "alternate canvas already active", refreshBeforeReceipt: false },
    { scenario: "B takes over during the canvas read", refreshBeforeReceipt: true }
  ] as const)("restores the correct watcher after $scenario with early refresh $refreshBeforeReceipt", async ({
    scenario,
    refreshBeforeReceipt
  }) => {
    const receipt = deferred<void>();
    const readBeforeRelease = deferred<string | null>();
    const releaseRead = deferred<void>();
    const listeners = new Set<(event: DesktopPackageFileChangeEvent) => void>();
    const staleRead = scenario === "old canvas read" || scenario === "old canvas read rejects";
    const aStaysSelected = scenario === "failed canvas read while A remains selected";
    const aRestored = scenario === "failed canvas read after A returns to its original directory";
    const failedRead = scenario === "failed canvas read" || aStaysSelected || aRestored;
    const bTakesOver = scenario === "B takes over during the canvas read";
    let catalog = [thirdProject, secondProject, managed];
    let activeCanvasId =
      scenario === "alternate canvas already active" ? "canvas-other" : "canvas-main";
    let bFails = true;
    let holdRead = true;
    let externalEdit: { root: string; canvasId: string } | undefined;
    const titles = new Map([
      [`${managed.rootPath}/canvas-main`, "A before rename"],
      [`${moved.rootPath}/canvas-main`, "Moved A default task"],
      [`${moved.rootPath}/canvas-other`, "Moved A alternate task"],
      [`${secondProject.rootPath}/canvas-main`, "B task"],
      [`${thirdProject.rootPath}/canvas-main`, "Unrelated task"]
    ]);
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn(async () => {
        catalog = [thirdProject, secondProject, { ...moved, activeCanvasId }];
        await receipt.promise;
        return moved;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        if (root === secondProject.rootPath && bFails) throw new Error(bError);
        const current = catalog.find((project) => project.rootPath === root);
        if (!current) throw new Error(`Missing project: ${root}`);
        const read = current.activeCanvasId;
        if (root === (aRestored ? managed.rootPath : moved.rootPath) && holdRead) {
          holdRead = false;
          readBeforeRelease.resolve(read);
          await releaseRead.promise;
          if (failedRead || scenario === "old canvas read rejects")
            throw new Error(activeReadError);
        }
        return read;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot, canvasId }) =>
        projectSnapshot({
          graph: {
            ...graph,
            tasks: [
              {
                ...graph.tasks[0],
                title:
                  externalEdit?.root === projectRoot && externalEdit.canvasId === canvasId
                    ? "Task after one external edit"
                    : (titles.get(`${projectRoot}/${canvasId}`) ?? "Missing task")
              }
            ]
          }
        })
      ),
      onPackageFileChanged: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    });
    bridgeState.api = api;
    render(<RenameSidebar onError={vi.fn()} initialSelection={managed} syncFiles />);
    const output = screen.getByTestId("rename-project-state");
    const refresh = screen.getByRole("button", { name: "Refresh projects" });
    await waitFor(() => expect(output).toHaveTextContent('"task":"A before rename"'));
    const oldWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    expect(oldWatch).toMatchObject({ projectRoot: managed.rootPath, canvasId: "canvas-main" });

    const input = await openRename("project");
    await userEvent.clear(input);
    await userEvent.type(input, `${moved.name}{Enter}`);
    if (!aStaysSelected) {
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      expect(await screen.findByRole("alert")).toHaveTextContent(bError);
    }
    if (refreshBeforeReceipt) {
      await userEvent.click(refresh);
      expect(await screen.findByRole("button", { name: moved.name })).toBeVisible();
      await waitFor(() => expect(refresh).toBeEnabled());
    }
    if (aRestored) {
      catalog = [thirdProject, secondProject, managed];
      titles.set(`${managed.rootPath}/canvas-main`, "Restored A task");
    }
    await act(async () => receipt.resolve());
    if (aStaysSelected) expect(output).toHaveTextContent('"task":"A before rename"');
    expect(await readBeforeRelease.promise).toBe(activeCanvasId);

    if (staleRead) {
      activeCanvasId = "canvas-other";
      const refreshedThird = { ...thirdProject, name: "Unrelated project after refresh" };
      catalog = [refreshedThird, secondProject, { ...moved, activeCanvasId }];
      await userEvent.click(refresh);
      expect(await screen.findByRole("button", { name: refreshedThird.name })).toBeVisible();
      await waitFor(() => expect(refresh).toBeEnabled());
    }
    if (bTakesOver) {
      bFails = false;
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      await waitFor(() => expect(output).toHaveTextContent('"task":"B task"'));
    }

    await act(async () => releaseRead.resolve());
    if (failedRead) {
      expect(output).toHaveTextContent(`"selected":"${managed.projectId}"`);
      expect(screen.getByRole("alert")).toHaveTextContent(
        aStaysSelected ? activeReadError : bError
      );
      expect(api.watchPackageFiles).toHaveBeenLastCalledWith(oldWatch);
      if (aStaysSelected) {
        activeCanvasId = "canvas-other";
        catalog = [thirdProject, secondProject, { ...moved, activeCanvasId }];
      }
      await userEvent.click(refresh);
      await waitFor(() => expect(refresh).toBeEnabled());
    }

    const current = bTakesOver ? secondProject : aRestored ? managed : moved;
    const currentCanvasId = bTakesOver ? "canvas-main" : activeCanvasId;
    await waitFor(() => {
      expect(output).toHaveTextContent(`"selected":"${current.projectId}"`);
      expect(output).toHaveTextContent(`"canvas":"${currentCanvasId}"`);
      expect(output).toHaveTextContent(
        `"task":"${titles.get(`${current.rootPath}/${currentCanvasId}`)}"`
      );
      expect(output).toHaveTextContent('"loading":false');
    });
    if (aRestored)
      expect(screen.queryByRole("textbox", { name: "Project name" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: current.name })).toHaveAttribute(
      "data-variant",
      "secondary"
    );
    expect(
      screen
        .getAllByTestId(`canvas-select-${currentCanvasId}`)
        .filter((button) => button.getAttribute("aria-current") === "page")
    ).toHaveLength(1);
    const watch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    expect(watch).toMatchObject({
      projectRoot: current.rootPath,
      workspaceRoot: current.workspaceRoot,
      canvasId: currentCanvasId
    });
    expect(api.unwatchPackageFiles).toHaveBeenCalledWith(oldWatch);
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(watch);
    expect(api.watchPackageFiles).not.toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: thirdProject.rootPath })
    );
    if (!watch) throw new Error("Expected a current package watcher");
    externalEdit = { root: current.rootPath, canvasId: currentCanvasId };
    act(() => {
      for (const listener of listeners)
        listener({
          ...watch,
          paths: ["package/manifest.json"],
          triggeredAt: "2026-12-10T00:00:00Z"
        });
    });
    await waitFor(() => expect(output).toHaveTextContent('"task":"Task after one external edit"'));
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
    if (!failedRead && !bTakesOver) expect(screen.getByRole("alert")).toHaveTextContent(bError);
  });
}
