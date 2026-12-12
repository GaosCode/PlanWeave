import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type {
  DesktopBridgeApi,
  DesktopPackageFileChangeEvent,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { deferred, projectSnapshot } from "./desktopProjectFixtures";
import { graph } from "./graphFixtures";
import {
  initialProject,
  openRename,
  projectRenameArguments,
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
const defaultCanvas = "canvas-main";
const alternateCanvas = "canvas-other";
const bError = "Cannot read B's active task canvas: invalid JSON";
const listError = "EACCES: permission denied reading projects";

async function renderManagedRename(bridgeState: RenameBridgeState) {
  const receipt = deferred<void>();
  const listeners = new Set<(event: DesktopPackageFileChangeEvent) => void>();
  let catalog = [thirdProject, secondProject, managed];
  const titles = new Map([
    [`${managed.rootPath}/${defaultCanvas}`, "A before rename"],
    [`${moved.rootPath}/${defaultCanvas}`, "Moved A default task"],
    [`${moved.rootPath}/${alternateCanvas}`, "Moved A alternate task"],
    [`${secondProject.rootPath}/${defaultCanvas}`, "B task"],
    [`${thirdProject.rootPath}/${defaultCanvas}`, "Unrelated task"]
  ]);
  const getSnapshot: DesktopBridgeApi["getDesktopProjectSnapshot"] = async ({
    projectRoot,
    canvasId
  }) =>
    projectSnapshot({
      graph: {
        ...graph,
        tasks: [
          { ...graph.tasks[0], title: titles.get(`${projectRoot}/${canvasId}`) ?? "Missing task" }
        ]
      }
    });
  const api = createDesktopBridgeMock({
    listProjects: vi.fn(async () => catalog),
    renameProject: vi.fn(async () => {
      catalog = [thirdProject, secondProject, moved];
      await receipt.promise;
      return moved;
    }),
    getActiveTaskCanvasId: vi.fn(async (root) => {
      const project = catalog.find((item) => item.rootPath === root);
      if (!project) throw new Error(`Missing project: ${root}`);
      return project.activeCanvasId;
    }),
    getDesktopProjectSnapshot: vi.fn(getSnapshot),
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
  const originalWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
  expect(originalWatch).toMatchObject({ projectRoot: managed.rootPath, canvasId: defaultCanvas });

  const input = await openRename("project");
  await userEvent.clear(input);
  await userEvent.type(input, `${moved.name}{Enter}`);
  expect(api.renameProject).toHaveBeenCalledExactlyOnceWith(
    ...projectRenameArguments(managed, moved.name)
  );

  const selectAlternateOnDisk = () => {
    catalog = [thirdProject, secondProject, { ...moved, activeCanvasId: alternateCanvas }];
    return catalog;
  };
  const openB = () => userEvent.click(screen.getByRole("button", { name: secondProject.name }));
  const clickRefresh = () => userEvent.click(refresh);
  const refreshFromSidebar = async () => {
    await clickRefresh();
    await waitFor(() => expect(refresh).toBeEnabled());
  };
  const expectCanvas = async (project: DesktopProjectSummary, canvasId: string) => {
    await waitFor(() => {
      expect(output).toHaveTextContent(`"selected":${JSON.stringify(project.projectId)}`);
      expect(output).toHaveTextContent(`"canvas":${JSON.stringify(canvasId)}`);
      expect(output).toHaveTextContent(
        `"task":${JSON.stringify(titles.get(`${project.rootPath}/${canvasId}`))}`
      );
      expect(output).toHaveTextContent('"loading":false');
    });
    expect(screen.getByRole("button", { name: project.name })).toHaveAttribute(
      "data-variant",
      "secondary"
    );
    expect(
      screen
        .getAllByTestId(`canvas-select-${canvasId}`)
        .some((button) => button.getAttribute("aria-current") === "page")
    ).toBe(true);
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectRoot: project.rootPath,
        workspaceRoot: project.workspaceRoot,
        canvasId
      })
    );
    expect(api.unwatchPackageFiles).toHaveBeenCalledWith(originalWatch);
  };
  const editWatchedCanvas = async (project: DesktopProjectSummary, canvasId: string) => {
    const watch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    if (!watch) throw new Error("Expected the current package watcher");
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(watch);
    titles.set(`${project.rootPath}/${canvasId}`, "Task after one external edit");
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
    expect(api.watchPackageFiles).not.toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: thirdProject.rootPath })
    );
  };
  return {
    api,
    getSnapshot,
    receipt,
    output,
    selectAlternateOnDisk,
    openB,
    clickRefresh,
    refreshFromSidebar,
    expectCanvas,
    editWatchedCanvas
  };
}

export function sidebarManagedRenameRefreshScenarios(bridgeState: RenameBridgeState) {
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
    { delivery: "resolved snapshot", navigation: "failed" },
    { delivery: "rejected snapshot", navigation: "failed" },
    { delivery: "watch registration", navigation: "failed" },
    { delivery: "resolved snapshot", navigation: "stayed in A" },
    { delivery: "resolved snapshot", navigation: "B takes over" },
    { delivery: "resolved snapshot", navigation: "B waits before refresh then succeeds" },
    { delivery: "resolved snapshot", navigation: "B waits before refresh then fails" },
    { delivery: "resolved snapshot", navigation: "B starts after refresh" }
  ] as const)("keeps the newer canvas and watcher after $delivery and $navigation navigation", async ({
    delivery,
    navigation
  }) => {
    const scene = await renderManagedRename(bridgeState);
    const { api } = scene;
    if (navigation !== "stayed in A") {
      vi.mocked(api.getActiveTaskCanvasId).mockRejectedValueOnce(new Error(bError));
      await scene.openB();
      expect(await screen.findByRole("alert")).toHaveTextContent(bError);
    }
    const started = deferred<Parameters<DesktopBridgeApi["getDesktopProjectSnapshot"]>[0]>();
    const release = deferred<void>();
    const oldWatchPending = delivery === "watch registration";
    if (oldWatchPending) {
      vi.mocked(api.watchPackageFiles).mockImplementationOnce(async (reference) => {
        started.resolve(reference);
        await release.promise;
      });
    } else {
      vi.mocked(api.getDesktopProjectSnapshot).mockImplementationOnce(async (reference) => {
        const snapshot = await scene.getSnapshot(reference);
        started.resolve(reference);
        await release.promise;
        if (delivery === "rejected snapshot") throw new Error("Retired rename snapshot failed");
        return snapshot;
      });
    }
    await act(async () => {
      scene.receipt.resolve();
      await started.promise;
    });
    const oldRead = await started.promise;
    expect(oldRead).toMatchObject({ projectRoot: moved.rootPath, canvasId: defaultCanvas });

    const pendingBSuccess = navigation === "B waits before refresh then succeeds";
    const pendingBFailure = navigation === "B waits before refresh then fails";
    const opensBAfterRefresh = navigation === "B starts after refresh";
    const bTakesOver = navigation === "B takes over" || pendingBSuccess || opensBAfterRefresh;
    const current = bTakesOver ? secondProject : moved;
    const currentCanvas = bTakesOver ? defaultCanvas : alternateCanvas;
    if (pendingBSuccess || pendingBFailure) {
      const openStarted = deferred<void>();
      const releaseOpen = deferred<void>();
      vi.mocked(api.getActiveTaskCanvasId).mockImplementationOnce(async (root) => {
        expect(root).toBe(secondProject.rootPath);
        openStarted.resolve();
        await releaseOpen.promise;
        if (pendingBFailure) throw new Error("B still cannot read its active canvas");
        return secondProject.activeCanvasId;
      });
      await scene.openB();
      await openStarted.promise;
      scene.selectAlternateOnDisk();
      const listsBeforeRefresh = vi.mocked(api.listProjects).mock.calls.length;
      await scene.clickRefresh();
      expect(api.listProjects).toHaveBeenCalledTimes(listsBeforeRefresh + 1);
      expect(api.getDesktopProjectSnapshot).not.toHaveBeenCalledWith(
        expect.objectContaining({ projectRoot: moved.rootPath, canvasId: alternateCanvas })
      );
      await act(async () => releaseOpen.resolve());
      if (pendingBFailure)
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "B still cannot read its active canvas"
        );
    } else if (opensBAfterRefresh) {
      const latest = scene.selectAlternateOnDisk();
      const releaseList = deferred<void>();
      vi.mocked(api.listProjects).mockImplementationOnce(async () => {
        await releaseList.promise;
        return latest;
      });
      await scene.clickRefresh();
      await scene.openB();
      await scene.expectCanvas(secondProject, defaultCanvas);
      await act(async () => releaseList.resolve());
    } else if (bTakesOver) await scene.openB();
    else {
      scene.selectAlternateOnDisk();
      await scene.refreshFromSidebar();
    }
    await scene.expectCanvas(current, currentCanvas);
    const currentWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    if (oldWatchPending) expect(api.unwatchPackageFiles).toHaveBeenCalledWith(oldRead);
    else expect(api.watchPackageFiles).not.toHaveBeenCalledWith(expect.objectContaining(oldRead));

    vi.mocked(api.listProjects).mockRejectedValueOnce(new Error(listError));
    await scene.refreshFromSidebar();
    expect(await screen.findByRole("alert")).toHaveTextContent(listError);
    await act(async () => release.resolve());

    await scene.expectCanvas(current, currentCanvas);
    expect(screen.getByRole("alert").textContent).toBe(listError);
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(currentWatch);
    await scene.editWatchedCanvas(current, currentCanvas);
  });

  it.each([
    "A stays selected",
    "B takes over",
    "healthy first read"
  ] as const)("restores the current project after the first automatic catalog read: %s", async (scenario) => {
    const scene = await renderManagedRename(bridgeState);
    const { api } = scene;
    if (scenario === "healthy first read") {
      await act(async () => scene.receipt.resolve());
      await scene.expectCanvas(moved, defaultCanvas);
      await scene.editWatchedCanvas(moved, defaultCanvas);
      return;
    }
    const listStarted = deferred<void>();
    const rejectList = deferred<void>();
    vi.mocked(api.listProjects).mockImplementationOnce(async () => {
      listStarted.resolve();
      await rejectList.promise;
      throw new Error(listError);
    });
    await act(async () => {
      scene.receipt.resolve();
      await listStarted.promise;
    });
    expect(api.getActiveTaskCanvasId).not.toHaveBeenCalledWith(
      moved.rootPath,
      projectInstanceIdentity(moved)
    );
    const bTakesOver = scenario === "B takes over";
    if (bTakesOver) {
      await scene.openB();
      await scene.expectCanvas(secondProject, defaultCanvas);
    }
    await act(async () => rejectList.resolve());
    if (bTakesOver) expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    else {
      expect(await screen.findByRole("alert")).toHaveTextContent(listError);
      expect(scene.output).toHaveTextContent(`"selected":${JSON.stringify(managed.projectId)}`);
      scene.selectAlternateOnDisk();
    }
    await scene.refreshFromSidebar();

    const current = bTakesOver ? secondProject : moved;
    const currentCanvas = bTakesOver ? defaultCanvas : alternateCanvas;
    await scene.expectCanvas(current, currentCanvas);
    if (!bTakesOver)
      expect(api.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(
        moved.rootPath,
        projectInstanceIdentity(moved)
      );
    await scene.editWatchedCanvas(current, currentCanvas);
  });
}
