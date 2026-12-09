import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { DesktopPackageFileChangeEvent, DesktopProjectSummary } from "@planweave-ai/runtime";
import { desktopCommandBridge } from "../../renderer/desktopCommandBridge";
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
    expect(api.renameProject).toHaveBeenCalledExactlyOnceWith(initialProject.projectId, "Saved A");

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
    expect(api.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(secondProject.rootPath);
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
      [initialProject.projectId, "First saved name"],
      [initialProject.projectId, "Second saved name"]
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
