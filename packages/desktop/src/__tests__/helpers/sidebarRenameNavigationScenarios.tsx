import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { DesktopPackageFileChangeEvent, DesktopProjectSummary } from "@planweave-ai/runtime";
import { desktopCommandBridge } from "../../renderer/desktopCommandBridge";
import { createDesktopBridgeMock, projectOverviewMock } from "../desktopBridgeMock";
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

export function sidebarRenameNavigationScenarios(bridgeState: RenameBridgeState) {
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
    { navigation: "none", delivery: "rename first", refresh: "none" },
    { navigation: "failure", delivery: "rename first", refresh: "none" },
    { navigation: "failure", delivery: "navigation first", refresh: "none" },
    { navigation: "success", delivery: "rename first", refresh: "none" },
    { navigation: "success", delivery: "navigation first", refresh: "none" },
    { navigation: "superseded recovery", delivery: "navigation first", refresh: "none" },
    { navigation: "failure", delivery: "navigation first", refresh: "before rename" },
    { navigation: "failure", delivery: "navigation first", refresh: "after rename" },
    { navigation: "success", delivery: "navigation first", refresh: "before rename" },
    { navigation: "success", delivery: "rename first", refresh: "after rename" },
    {
      navigation: "failure",
      delivery: "navigation first",
      refresh: "during successful confirmation"
    },
    {
      navigation: "failure",
      delivery: "navigation first",
      refresh: "during rejected confirmation"
    },
    {
      navigation: "failure",
      delivery: "navigation first",
      refresh: "after rejected confirmation"
    },
    {
      navigation: "success",
      delivery: "navigation first",
      refresh: "after rejected confirmation"
    },
    {
      navigation: "success",
      delivery: "navigation first",
      refresh: "during successful confirmation"
    }
  ] as const)("recovers a moved managed project with navigation $navigation, $delivery and refresh $refresh", async ({
    navigation,
    delivery,
    refresh
  }) => {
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
    const renameResult = deferred<void>();
    const navigationResult = deferred<void>();
    const recoveryResult = deferred<void>();
    const listeners = new Set<(event: DesktopPackageFileChangeEvent) => void>();
    const readError = "Cannot read B's active task canvas: invalid JSON";
    const titles = new Map([
      [managed.rootPath, "A before move"],
      [moved.rootPath, "A after move"],
      [secondProject.rootPath, "B task"],
      [thirdProject.rootPath, "C task"]
    ]);
    const supersedesRecovery = navigation === "superseded recovery";
    const navigationFails = navigation === "failure" || supersedesRecovery;
    const refreshDuringConfirmation =
      refresh === "during successful confirmation" || refresh === "during rejected confirmation";
    const refreshAfterConfirmationFailure = refresh === "after rejected confirmation";
    const confirmCatalog = refreshDuringConfirmation || refreshAfterConfirmationFailure;
    let catalog = [thirdProject, secondProject, managed];
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn(async () => {
        catalog = [thirdProject, secondProject, moved];
        await renameResult.promise;
        return moved;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        const project = catalog.find((project) => project.rootPath === root);
        if (!project) throw new Error(`Project no longer exists at ${root}`);
        if (root === secondProject.rootPath) {
          await navigationResult.promise;
          if (navigationFails) throw new Error(readError);
        }
        if (supersedesRecovery && root === moved.rootPath) await recoveryResult.promise;
        return project.activeCanvasId;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: {
            ...graph,
            tasks: [{ ...graph.tasks[0], title: titles.get(projectRoot) ?? "Unknown task" }]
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
    await waitFor(() => expect(output).toHaveTextContent('"task":"A before move"'));
    const oldWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    expect(oldWatch).toMatchObject({ projectRoot: managed.rootPath, canvasId: "canvas-main" });
    const input = await openRename("project");
    await userEvent.clear(input);
    await userEvent.type(input, `${moved.name}{Enter}`);
    expect(api.renameProject).toHaveBeenCalledExactlyOnceWith(
      ...projectRenameArguments(managed, moved.name)
    );
    expect(catalog).toEqual([thirdProject, secondProject, moved]);

    const refreshButton = screen.getByRole("button", { name: "Refresh projects" });

    if (navigation !== "none") {
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      expect(api.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(
        secondProject.rootPath,
        projectInstanceIdentity(secondProject)
      );
      if (delivery === "rename first") {
        await act(async () => renameResult.resolve());
        expect(screen.getByRole("button", { name: moved.name })).toBeVisible();
        expect(output).toHaveTextContent(`"selected":"${managed.projectId}"`);
        expect(api.watchPackageFiles).toHaveBeenLastCalledWith(oldWatch);
      }
      await act(async () => navigationResult.resolve());
      if (navigationFails) expect(screen.getByRole("alert").textContent).toBe(readError);
    }
    if (refresh === "before rename" || confirmCatalog) {
      await userEvent.click(refreshButton);
      expect(await screen.findByRole("button", { name: moved.name })).toBeVisible();
      await waitFor(() => expect(refreshButton).toBeEnabled());
      const stillSelected = navigationFails ? managed : secondProject;
      expect(output).toHaveTextContent(`"selected":"${stillSelected.projectId}"`);
      expect(output).toHaveTextContent(`"task":"${titles.get(stillSelected.rootPath)}"`);
      expect(api.watchPackageFiles).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectRoot: stillSelected.rootPath })
      );
    }
    const watchBeforeConfirmation = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    const confirmationStarted = deferred<void>();
    const releaseConfirmation = deferred<void>();
    if (confirmCatalog) {
      vi.mocked(api.listProjects).mockImplementationOnce(async () => {
        const read = catalog;
        confirmationStarted.resolve();
        await releaseConfirmation.promise;
        if (refresh === "during rejected confirmation" || refreshAfterConfirmationFailure)
          throw new Error("EACCES: permission denied reading projects");
        return read;
      });
    }
    await act(async () => renameResult.resolve());
    if (confirmCatalog) {
      await confirmationStarted.promise;
      const newerThird = { ...thirdProject, name: "Third project after second refresh" };
      catalog = [newerThird, secondProject, moved];
      if (refreshAfterConfirmationFailure) {
        await act(async () => releaseConfirmation.resolve());
        expect(output).toHaveTextContent(
          `"selected":"${navigationFails ? managed.projectId : secondProject.projectId}"`
        );
        expect(api.watchPackageFiles).toHaveBeenLastCalledWith(watchBeforeConfirmation);
        if (navigationFails) expect(screen.getByRole("alert").textContent).toBe(readError);
      }
      await userEvent.click(refreshButton);
      expect(await screen.findByRole("button", { name: newerThird.name })).toBeVisible();
      await waitFor(() => expect(refreshButton).toBeEnabled());
      if (refreshDuringConfirmation) {
        expect(api.watchPackageFiles).toHaveBeenLastCalledWith(watchBeforeConfirmation);
        await act(async () => releaseConfirmation.resolve());
      }
      expect(screen.getByRole("button", { name: newerThird.name })).toBeVisible();
    }
    if (supersedesRecovery) {
      expect(api.getActiveTaskCanvasId).toHaveBeenLastCalledWith(
        moved.rootPath,
        projectInstanceIdentity(moved)
      );
      await userEvent.click(screen.getByRole("button", { name: thirdProject.name }));
      await waitFor(() => expect(output).toHaveTextContent('"task":"C task"'));
      await act(async () => recoveryResult.resolve());
    }

    const current = supersedesRecovery
      ? thirdProject
      : navigation === "success"
        ? secondProject
        : moved;
    await waitFor(() => {
      expect(output).toHaveTextContent(`"selected":"${current.projectId}"`);
      expect(output).toHaveTextContent('"loading":false');
    });
    if (refresh === "after rename") {
      await userEvent.click(refreshButton);
      await waitFor(() => expect(refreshButton).toBeEnabled());
      expect(output).toHaveTextContent(`"selected":"${current.projectId}"`);
    }
    expect(screen.getByRole("button", { name: moved.name })).toBeVisible();
    expect(screen.getByRole("button", { name: current.name })).toHaveAttribute(
      "data-variant",
      "secondary"
    );
    expect(output).toHaveTextContent('"canvas":"canvas-main"');
    expect(output).toHaveTextContent(`"task":"${titles.get(current.rootPath)}"`);
    const watch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    expect(watch).toMatchObject({
      projectRoot: current.rootPath,
      workspaceRoot: current.workspaceRoot,
      canvasId: "canvas-main"
    });
    expect(api.unwatchPackageFiles).toHaveBeenCalledWith(oldWatch);
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(watch);
    if (confirmCatalog && navigation === "success") {
      expect(watch).toEqual(watchBeforeConfirmation);
      expect(api.watchPackageFiles).not.toHaveBeenCalledWith(
        expect.objectContaining({ projectRoot: moved.rootPath })
      );
    }
    if (!supersedesRecovery)
      expect(api.watchPackageFiles).not.toHaveBeenCalledWith(
        expect.objectContaining({ projectRoot: thirdProject.rootPath })
      );
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
    if (!watch) throw new Error("Expected a current native registration");

    titles.set(current.rootPath, "Task after one external edit");
    act(() => {
      for (const listener of listeners) {
        listener({
          ...watch,
          paths: ["package/manifest.json"],
          triggeredAt: "2026-12-09T00:00:00Z"
        });
      }
    });
    await waitFor(() => expect(output).toHaveTextContent('"task":"Task after one external edit"'));
    if (navigation === "failure" && refresh !== "after rename" && !refreshAfterConfirmationFailure)
      expect(screen.getByRole("alert").textContent).toBe(readError);
    else expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it.each([
    "no rename",
    "rejected rename"
  ] as const)("falls back after deleting the current managed project with %s", async (rename) => {
    const managed = { ...initialProject, kind: "managed" as const, sourceRoot: null };
    let catalog = [managed, secondProject];
    const renameError = "The managed project could not be renamed";
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn().mockRejectedValue(new Error(renameError)),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: {
            ...graph,
            tasks: [{ ...graph.tasks[0], title: `Task from ${projectRoot}` }]
          }
        })
      )
    });
    bridgeState.api = api;
    render(<RenameSidebar onError={vi.fn()} initialSelection={managed} />);
    const output = screen.getByTestId("rename-project-state");
    await waitFor(() => expect(output).toHaveTextContent(`"task":"Task from ${managed.rootPath}"`));
    const oldWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    if (rename === "rejected rename") {
      const input = await openRename("project");
      await userEvent.clear(input);
      await userEvent.type(input, "Attempted rename{Enter}");
      expect(await screen.findByRole("alert")).toHaveTextContent(renameError);
    }

    catalog = [secondProject, thirdProject];
    await userEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
    await waitFor(() =>
      expect(output).toHaveTextContent(`"task":"Task from ${secondProject.rootPath}"`)
    );
    expect(screen.getByRole("button", { name: secondProject.name })).toHaveAttribute(
      "data-variant",
      "secondary"
    );
    expect(api.unwatchPackageFiles).toHaveBeenCalledWith(oldWatch);
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectRoot: secondProject.rootPath })
    );
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it.each([
    "rename before navigation",
    "navigation before rename",
    "navigation before rename directory",
    "an earlier manual refresh"
  ] as const)("keeps a single B navigation and the saved A name with %s", async (order) => {
    const rename = deferred<void>();
    const activeCanvas = deferred<void>();
    const renameDirectory = deferred<void>();
    const freshDirectory = deferred<void>();
    const listeners = new Set<(event: DesktopPackageFileChangeEvent) => void>();
    const refreshedThirdProject = { ...thirdProject, name: "Refreshed third project" };
    let projects: DesktopProjectSummary[] = [initialProject, secondProject, thirdProject];
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => projects),
      renameProject: vi.fn(async (_projectId, name) => {
        await rename.promise;
        const renamed = { ...initialProject, name };
        projects = [renamed, secondProject, refreshedThirdProject];
        return renamed;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        const canvasId =
          projects.find((project) => project.rootPath === root)?.activeCanvasId ?? null;
        await activeCanvas.promise;
        return canvasId;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: {
            ...graph,
            projectTitle:
              projectRoot === secondProject.rootPath ? "Current B graph" : "Demo project"
          }
        })
      ),
      onPackageFileChanged: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    });
    bridgeState.api = api;
    render(<RenameSidebar onError={vi.fn()} />);
    const output = screen.getByTestId("rename-project-state");
    await waitFor(() => expect(output).toHaveTextContent('"graph":"Demo project"'));
    const input = await openRename("project");
    await userEvent.clear(input);
    await userEvent.type(input, "Saved A{Enter}");
    expect(api.renameProject).toHaveBeenCalledExactlyOnceWith(
      ...projectRenameArguments(initialProject, "Saved A")
    );

    if (order === "navigation before rename directory") {
      vi.mocked(api.listProjects).mockImplementationOnce(async () => {
        const catalog = projects;
        await renameDirectory.promise;
        return catalog;
      });
      await act(async () => rename.resolve());
      expect(api.listProjects).toHaveBeenCalledTimes(2);
    }
    if (order === "an earlier manual refresh") {
      vi.mocked(api.listProjects)
        .mockImplementationOnce(async () => {
          const catalog = projects;
          expect(catalog[0]?.name).toBe(initialProject.name);
          await renameDirectory.promise;
          return catalog;
        })
        .mockImplementationOnce(async () => {
          await freshDirectory.promise;
          return projects;
        });
      await userEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
      expect(api.listProjects).toHaveBeenCalledTimes(2);
    }

    await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
    expect(api.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(
      secondProject.rootPath,
      projectInstanceIdentity(secondProject)
    );
    if (order === "rename before navigation" || order === "an earlier manual refresh") {
      await act(async () => rename.resolve());
      expect(output).toHaveTextContent(`"selected":"${initialProject.projectId}"`);
    }
    if (order === "an earlier manual refresh") {
      expect(screen.getByRole("button", { name: "Saved A" })).toBeVisible();
      await act(async () => renameDirectory.resolve());
      expect(screen.getByRole("button", { name: "Saved A" })).toBeVisible();
      await act(async () => freshDirectory.resolve());
      expect(screen.getByRole("button", { name: "Refreshed third project" })).toBeVisible();
      expect(output).toHaveTextContent(`"selected":"${initialProject.projectId}"`);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    }

    await act(async () => activeCanvas.resolve());
    await waitFor(() => expect(output).toHaveTextContent('"graph":"Current B graph"'));
    const reference = vi.mocked(api.watchPackageFiles).mock.calls.at(-1)?.[0];
    expect(reference).toMatchObject({
      projectRoot: secondProject.rootPath,
      canvasId: "canvas-main"
    });
    if (!reference) throw new Error("Expected the B watcher");

    await act(async () => {
      rename.resolve();
      renameDirectory.resolve();
    });
    expect(output).toHaveTextContent(`"selected":"${secondProject.projectId}"`);
    expect(output).toHaveTextContent('"canvas":"canvas-main"');
    expect(output).toHaveTextContent('"graph":"Current B graph"');
    expect(projects[0]?.name).toBe("Saved A");
    expect(screen.getByRole("button", { name: "Saved A" })).toBeVisible();
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(reference);
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(reference);
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();

    const observed = vi.fn();
    const unsubscribe = desktopCommandBridge(api).onPackageFileChanged(observed);
    try {
      const event = {
        ...reference,
        paths: ["package/manifest.json"],
        triggeredAt: "2026-12-09T00:00:00Z"
      };
      act(() => {
        for (const listener of listeners) listener(event);
      });
      expect(observed).toHaveBeenCalledExactlyOnceWith(event);
    } finally {
      unsubscribe();
    }
  });

  it.each([
    { destination: "original", navigation: "success" },
    { destination: "third", navigation: "success" },
    { destination: "original", navigation: "failure" },
    { destination: "third", navigation: "failure" },
    { destination: "original", navigation: "failure after another refresh" },
    { destination: "local", navigation: "success" }
  ] as const)("keeps the authoritative managed identity when a rename receipt arrives after a catalog refresh to $destination and B navigation $navigation", async ({
    destination,
    navigation
  }) => {
    const managed = {
      ...initialProject,
      kind: "managed" as const,
      sourceRoot: null,
      rootPath: `/tmp/sidebar-rename-test/projects/${initialProject.projectId}`,
      workspaceRoot: `/tmp/sidebar-rename-test/projects/${initialProject.projectId}`,
      managedDirectoryIdentity: { dev: 1, ino: 1, birthtimeMs: 100 }
    };
    const intermediate = {
      ...managed,
      name: "Managed intermediate",
      projectId: "managed-intermediate",
      rootPath: "/tmp/sidebar-rename-test/projects/managed-intermediate",
      workspaceRoot: "/tmp/sidebar-rename-test/projects/managed-intermediate"
    };
    const finalProject =
      destination === "original"
        ? managed
        : destination === "local"
          ? intermediate
          : {
              ...managed,
              name: "Managed final",
              projectId: "managed-final",
              rootPath: "/tmp/sidebar-rename-test/projects/managed-final",
              workspaceRoot: "/tmp/sidebar-rename-test/projects/managed-final"
            };
    const write = deferred<void>();
    const receipt = deferred<void>();
    const navigationResult = deferred<void>();
    const waitsForNewerCatalog = navigation === "failure after another refresh";
    const listeners = new Set<(event: DesktopPackageFileChangeEvent) => void>();
    const updatedThird = { ...thirdProject, name: "Third project after refresh" };
    const readError = "Cannot read B's active task canvas: invalid JSON";
    const titles = new Map([
      [managed.rootPath, "Original managed task"],
      [intermediate.rootPath, "Intermediate managed task"],
      [secondProject.rootPath, "B task"]
    ]);
    let currentManaged = managed;
    let otherProject = thirdProject;
    const api = createDesktopBridgeMock({
      getProjectOverview: projectOverviewMock(() => [otherProject, currentManaged, secondProject]),
      listProjects: vi.fn(async () => [otherProject, currentManaged, secondProject]),
      renameProject: vi.fn(async () => {
        if (destination === "local") await write.promise;
        currentManaged = intermediate;
        await receipt.promise;
        return intermediate;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        if (root === secondProject.rootPath && navigation !== "success") {
          if (waitsForNewerCatalog) await navigationResult.promise;
          throw new Error(readError);
        }
        const project = [currentManaged, secondProject, otherProject].find(
          (item) => item.rootPath === root
        );
        if (!project) throw new Error(`No project at ${root}`);
        return project.activeCanvasId;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: {
            ...graph,
            tasks: [{ ...graph.tasks[0], title: titles.get(projectRoot) ?? "Unknown task" }]
          }
        })
      ),
      onPackageFileChanged: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    });
    bridgeState.api = api;
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={managed}
        initialPinnedProjectIds={[managed.projectId]}
        syncFiles
      />
    );
    const output = screen.getByTestId("rename-project-state");
    await waitFor(() => expect(output).toHaveTextContent('"task":"Original managed task"'));
    expect(output).toHaveTextContent(`"selected":"${managed.projectId}"`);
    const originalWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    const originalRuntimeWatch = vi.mocked(api.watchRuntimeState).mock.lastCall?.[0];
    expect(originalWatch).toMatchObject({ projectRoot: managed.rootPath });
    const input = await openRename("project");
    await userEvent.clear(input);
    await userEvent.type(input, `${intermediate.name}{Enter}`);
    expect(api.renameProject).toHaveBeenCalledExactlyOnceWith(
      ...projectRenameArguments(managed, intermediate.name)
    );
    expect(currentManaged).toEqual(destination === "local" ? managed : intermediate);

    await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
    if (navigation === "success") {
      await waitFor(() => expect(output).toHaveTextContent('"task":"B task"'));
    } else if (!waitsForNewerCatalog) {
      expect(await screen.findByRole("alert")).toHaveTextContent(readError);
      expect(output).toHaveTextContent('"task":"Original managed task"');
    }
    const watchBeforeRefresh = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    expect(watchBeforeRefresh).toMatchObject({
      projectRoot: navigation === "success" ? secondProject.rootPath : managed.rootPath
    });

    if (waitsForNewerCatalog) {
      currentManaged = {
        ...intermediate,
        name: "Managed before the original name was restored",
        projectId: "managed-followup",
        rootPath: "/tmp/sidebar-rename-test/projects/managed-followup",
        workspaceRoot: "/tmp/sidebar-rename-test/projects/managed-followup"
      };
    } else if (destination !== "local") {
      currentManaged = finalProject;
    }
    titles.set(finalProject.rootPath, "Final managed task");
    otherProject = updatedThird;
    await userEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
    expect(await screen.findByRole("button", { name: updatedThird.name })).toBeVisible();
    if (currentManaged !== managed || navigation === "success")
      expect(screen.getByRole("button", { name: currentManaged.name })).toBeVisible();

    await act(async () => write.resolve());
    const readsBeforeConfirmation = vi.mocked(api.listProjects).mock.calls.length;
    await act(async () => receipt.resolve());
    if (waitsForNewerCatalog) {
      expect(api.listProjects).toHaveBeenCalledTimes(readsBeforeConfirmation + 1);
      expect(output).toHaveTextContent('"task":"Original managed task"');
      expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(originalWatch);
      currentManaged = finalProject;
      otherProject = { ...updatedThird, name: "Third project after the newer refresh" };
      await userEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
      expect(await screen.findByRole("button", { name: otherProject.name })).toBeVisible();
      await act(async () => navigationResult.resolve());
      expect(await screen.findByRole("alert")).toHaveTextContent(readError);
    }
    if (waitsForNewerCatalog)
      expect(screen.queryByRole("textbox", { name: "Project name" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: finalProject.name })).toHaveLength(1);
    if (destination !== "local")
      expect(screen.queryByRole("button", { name: intermediate.name })).not.toBeInTheDocument();
    if (destination !== "original")
      expect(screen.queryByRole("button", { name: managed.name })).not.toBeInTheDocument();
    expect(output).toHaveTextContent(`"pinned":${JSON.stringify([finalProject.projectId])}`);
    expect(
      vi
        .mocked(api.getActiveTaskCanvasId)
        .mock.calls.filter(([root]) => root === secondProject.rootPath)
    ).toEqual([[secondProject.rootPath, projectInstanceIdentity(secondProject)]]);
    const publishFileEdit = async (selected: DesktopProjectSummary, title: string) => {
      const watch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
      expect(watch).toMatchObject({
        projectRoot: selected.rootPath,
        workspaceRoot: selected.workspaceRoot,
        canvasId: selected.activeCanvasId
      });
      expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(watch);
      if (!watch) throw new Error("Expected a current package watcher");
      titles.set(selected.rootPath, title);
      act(() => {
        for (const listener of listeners) {
          listener({
            ...watch,
            paths: ["package/manifest.json"],
            triggeredAt: "2026-12-09T00:00:00Z"
          });
        }
      });
      await waitFor(() => expect(output).toHaveTextContent(`"task":"${title}"`));
    };
    if (navigation === "success") {
      expect(output).toHaveTextContent(`"selected":"${secondProject.projectId}"`);
      expect(output).toHaveTextContent('"task":"B task"');
      expect(api.watchPackageFiles).toHaveBeenLastCalledWith(watchBeforeRefresh);
      await publishFileEdit(secondProject, "B task after one file change");
    } else if (destination === "third") {
      expect(output).toHaveTextContent('"loading":false');
      expect(screen.getByRole("alert")).toHaveTextContent(readError);
      expect(screen.getByRole("button", { name: finalProject.name })).toHaveAttribute(
        "data-variant",
        "secondary"
      );
      expect(api.unwatchRuntimeState).toHaveBeenCalledWith(originalRuntimeWatch);
    }

    expect(api.unwatchPackageFiles).toHaveBeenCalledWith(originalWatch);
    expect(api.watchPackageFiles).not.toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: otherProject.rootPath })
    );
    if (navigation === "success")
      await userEvent.click(screen.getByRole("button", { name: finalProject.name }));
    await waitFor(() => expect(output).toHaveTextContent('"task":"Final managed task"'));
    expect(output).toHaveTextContent(`"selected":"${finalProject.projectId}"`);
    expect(output).toHaveTextContent(`"canvas":"${finalProject.activeCanvasId}"`);
    expect(api.getActiveTaskCanvasId).toHaveBeenLastCalledWith(
      finalProject.rootPath,
      projectInstanceIdentity(finalProject)
    );
    await publishFileEdit(finalProject, "Final task after one file change");
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
    if (waitsForNewerCatalog || (navigation === "failure" && destination === "third"))
      expect(screen.getByRole("alert")).toHaveTextContent(readError);
    else expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    { order: "external restore before list publication", externalName: initialProject.name },
    { order: "external rename before list publication", externalName: "Another client name" },
    { order: "list publication before local write", externalName: null }
  ] as const)("shows the persisted A name with $order and a late local receipt", async ({
    externalName
  }) => {
    const write = deferred<void>();
    const receipt = deferred<void>();
    const localName = "First locally saved name";
    const refreshedThird = { ...thirdProject, name: "Refreshed unrelated project" };
    let alpha = initialProject;
    let third = thirdProject;
    const renameProject = vi.fn(async (_projectId: string, name: string) => {
      if (externalName === null) await write.promise;
      const persisted = { ...initialProject, name };
      alpha = persisted;
      await receipt.promise;
      return persisted;
    });
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => [alpha, secondProject, third]),
      renameProject,
      getActiveTaskCanvasId: vi.fn(async () => secondProject.activeCanvasId),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: {
            ...graph,
            projectTitle:
              projectRoot === secondProject.rootPath ? "Current B graph" : "Demo project"
          }
        })
      )
    });
    bridgeState.api = api;
    render(<RenameSidebar onError={vi.fn()} />);
    const output = screen.getByTestId("rename-project-state");
    await waitFor(() => expect(output).toHaveTextContent('"graph":"Demo project"'));
    const input = await openRename("project");
    await userEvent.clear(input);
    await userEvent.type(input, `${localName}{Enter}`);
    expect(renameProject).toHaveBeenCalledExactlyOnceWith(
      ...projectRenameArguments(initialProject, localName)
    );
    expect(alpha.name).toBe(externalName === null ? initialProject.name : localName);

    await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
    await waitFor(() => expect(output).toHaveTextContent('"graph":"Current B graph"'));
    const reference = vi.mocked(api.watchPackageFiles).mock.calls.at(-1)?.[0];
    expect(reference).toMatchObject({
      projectRoot: secondProject.rootPath,
      canvasId: "canvas-main"
    });

    if (externalName !== null) alpha = { ...initialProject, name: externalName };
    third = refreshedThird;
    await userEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
    expect(await screen.findByRole("button", { name: refreshedThird.name })).toBeVisible();
    expect(screen.getByRole("button", { name: alpha.name })).toBeVisible();
    expect(screen.queryByRole("button", { name: localName })).not.toBeInTheDocument();

    await act(async () => write.resolve());
    await act(async () => receipt.resolve());
    expect(alpha.name).toBe(externalName ?? localName);
    expect(screen.getByRole("button", { name: alpha.name })).toBeVisible();
    if (externalName !== null)
      expect(screen.queryByRole("button", { name: localName })).not.toBeInTheDocument();
    expect(output).toHaveTextContent(`"selected":"${secondProject.projectId}"`);
    expect(output).toHaveTextContent('"canvas":"canvas-main"');
    expect(output).toHaveTextContent('"graph":"Current B graph"');
    expect(api.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(
      secondProject.rootPath,
      projectInstanceIdentity(secondProject)
    );
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(reference);
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(reference);
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it.each([
    "commit order",
    "reverse delivery"
  ] as const)("shows A's latest committed name with B pending and rename receipts in %s", async (order) => {
    const older = deferred<void>();
    const newer = deferred<void>();
    const navigation = deferred<void>();
    let firstProject = initialProject;
    const persistProject = async (name: string, delivery: Promise<void>) => {
      const renamed = { ...initialProject, name };
      firstProject = renamed;
      await delivery;
      return renamed;
    };
    const renameProject = vi
      .fn()
      .mockImplementationOnce((_projectId: string, name: string) =>
        persistProject(name, older.promise)
      )
      .mockImplementationOnce((_projectId: string, name: string) =>
        persistProject(name, newer.promise)
      );
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => [firstProject, secondProject]),
      renameProject,
      getActiveTaskCanvasId: vi.fn(async () => {
        await navigation.promise;
        return secondProject.activeCanvasId;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: {
            ...graph,
            projectTitle:
              projectRoot === secondProject.rootPath ? "Current B graph" : "Demo project"
          }
        })
      )
    });
    bridgeState.api = api;
    render(<RenameSidebar onError={vi.fn()} />);
    const input = await openRename("project");
    await userEvent.clear(input);
    await userEvent.type(input, "First saved name{Enter}{Escape}");
    const reopened = await openRename("project");
    await userEvent.clear(reopened);
    await userEvent.type(reopened, "Second saved name{Enter}");
    expect(renameProject.mock.calls).toEqual([
      projectRenameArguments(initialProject, "First saved name"),
      projectRenameArguments(initialProject, "Second saved name")
    ]);
    await userEvent.click(screen.getByRole("button", { name: secondProject.name }));

    const [first, last] = order === "commit order" ? [older, newer] : [newer, older];
    await act(async () => first.resolve());
    await act(async () => last.resolve());
    await act(async () => navigation.resolve());

    const output = screen.getByTestId("rename-project-state");
    await waitFor(() => expect(output).toHaveTextContent('"graph":"Current B graph"'));
    expect(firstProject.name).toBe("Second saved name");
    expect(screen.getByRole("button", { name: "Second saved name" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "First saved name" })).not.toBeInTheDocument();
  });
}
