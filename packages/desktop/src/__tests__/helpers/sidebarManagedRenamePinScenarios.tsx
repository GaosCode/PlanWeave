import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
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

const managed: DesktopProjectSummary = { ...initialProject, kind: "managed", sourceRoot: null };
const moved = {
  ...managed,
  projectId: "pin-rename-target",
  name: "Managed pin rename target",
  rootPath: "/tmp/sidebar-rename-test/projects/pin-rename-target",
  workspaceRoot: "/tmp/sidebar-rename-test/projects/pin-rename-target"
};
const readError = "Cannot read B's active task canvas: invalid JSON";
const confirmationError = "EACCES: permission denied reading project catalog";

export function sidebarManagedRenamePinScenarios(bridgeState: RenameBridgeState) {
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
    "B stays",
    "A stays",
    "user unpins",
    "catalog succeeds before failed confirmation arrives",
    "target already pinned",
    "same name with a different project ID",
    "same target ID with a different workspace root",
    "Home changed"
  ] as const)("handles a rejected managed rename catalog confirmation when %s", async (scenario) => {
    let catalog: DesktopProjectSummary[] = [thirdProject, secondProject, managed];
    const renameReceipt = deferred<void>();
    const confirmationStarted = deferred<void>();
    const confirmationDelivery = deferred<void>();
    const bravoWins = scenario !== "A stays";
    const refreshFirst = scenario === "catalog succeeds before failed confirmation arrives";
    const wrongId = scenario === "same name with a different project ID";
    const wrongWorkspace = scenario === "same target ID with a different workspace root";
    const homeChanged = scenario === "Home changed";
    const unpins = scenario === "user unpins";
    const initiallyPinned =
      scenario === "target already pinned"
        ? [managed.projectId, thirdProject.projectId, moved.projectId]
        : [managed.projectId, thirdProject.projectId];
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn(async () => {
        catalog = [thirdProject, secondProject, moved];
        await renameReceipt.promise;
        return moved;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        if (!bravoWins && root === secondProject.rootPath) throw new Error(readError);
        const project = catalog.find((item) => item.rootPath === root);
        if (!project) throw new Error(`No project at ${root}`);
        return project.activeCanvasId;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: {
            ...graph,
            tasks: [{ ...graph.tasks[0], title: `Task at ${projectRoot}` }]
          }
        })
      )
    });
    bridgeState.api = api;
    const onError = vi.fn();
    const sidebar = render(
      <RenameSidebar
        onError={onError}
        initialSelection={managed}
        initialPinnedProjectIds={initiallyPinned}
      />
    );
    const output = screen.getByTestId("rename-project-state");
    const expectPins = (ids: string[]) =>
      expect(output).toHaveTextContent(`"pinned":${JSON.stringify(ids)}`);
    await waitFor(() => expect(output).toHaveTextContent(`Task at ${managed.rootPath}`));

    const editor = await openRename("project");
    await userEvent.clear(editor);
    await userEvent.type(editor, `${moved.name}{Enter}`);
    expect(api.renameProject).toHaveBeenCalledExactlyOnceWith(managed.projectId, moved.name);
    await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
    if (bravoWins) {
      await waitFor(() => expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`));
    } else {
      expect(await screen.findByRole("alert")).toHaveTextContent(readError);
    }
    const watchBefore = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];

    if (unpins) {
      fireEvent.contextMenu(await screen.findByRole("button", { name: managed.name }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Unpin project" }));
    }
    const pinsBeforeConfirmation = unpins ? [thirdProject.projectId] : initiallyPinned;
    expectPins(pinsBeforeConfirmation);

    const refresh = screen.getByRole("button", { name: "Refresh projects" });
    await userEvent.click(refresh);
    expect(await screen.findByRole("button", { name: moved.name })).toBeVisible();
    await waitFor(() => expect(refresh).toBeEnabled());
    expectPins(pinsBeforeConfirmation);

    vi.mocked(api.listProjects).mockImplementationOnce(async () => {
      confirmationStarted.resolve();
      await confirmationDelivery.promise;
      throw new Error(confirmationError);
    });
    await act(async () => renameReceipt.resolve());
    await confirmationStarted.promise;
    if (!refreshFirst) await act(async () => confirmationDelivery.resolve());

    const movedInCatalog = wrongId
      ? { ...moved, projectId: "unrelated-name-match" }
      : wrongWorkspace
        ? { ...moved, workspaceRoot: "/tmp/sidebar-rename-test/projects/other-workspace" }
        : moved;
    const latestThird = { ...thirdProject, name: "Third project after healthy refresh" };
    catalog = [latestThird, secondProject, movedInCatalog];
    if (homeChanged) {
      sidebar.rerender(
        <RenameSidebar
          onError={onError}
          home="/tmp/sidebar-rename-test/other-home"
          targetProjectId={secondProject.projectId}
          initialSelection={managed}
          initialPinnedProjectIds={initiallyPinned}
        />
      );
      await waitFor(() => expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`));
    }
    await userEvent.click(refresh);
    expect(await screen.findByRole("button", { name: latestThird.name })).toBeVisible();
    await waitFor(() => expect(refresh).toBeEnabled());

    const movesPin = !unpins && !wrongId && !wrongWorkspace && !homeChanged;
    const expectedPins = movesPin
      ? [moved.projectId, thirdProject.projectId]
      : pinsBeforeConfirmation;
    expectPins(expectedPins);
    if (refreshFirst) {
      await act(async () => confirmationDelivery.resolve());
      expectPins(expectedPins);
    }
    if (wrongId || wrongWorkspace) {
      catalog = [latestThird, secondProject, moved];
      await userEvent.click(refresh);
      await waitFor(() => expect(refresh).toBeEnabled());
      expectPins(pinsBeforeConfirmation);
    }
    fireEvent.contextMenu(screen.getByRole("button", { name: moved.name }));
    expect(
      await screen.findByRole("menuitem", { name: movesPin ? "Unpin project" : "Pin project" })
    ).toBeVisible();

    const stillSelected = bravoWins ? secondProject : moved;
    expect(output).toHaveTextContent(`"selected":"${stillSelected.projectId}"`);
    expect(output).toHaveTextContent(`Task at ${stillSelected.rootPath}`);
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectRoot: stillSelected.rootPath,
        workspaceRoot: stillSelected.workspaceRoot,
        canvasId: stillSelected.activeCanvasId
      })
    );
    if (bravoWins && !homeChanged) {
      expect(api.watchPackageFiles).toHaveBeenLastCalledWith(watchBefore);
      expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(watchBefore);
    }
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalledWith(confirmationError);
  });

  it.each([
    "independent moves",
    "a newer move of the first target"
  ] as const)("keeps pin ownership with %s", async (scenario) => {
    const independent = scenario === "independent moves";
    const thirdManaged: DesktopProjectSummary = {
      ...thirdProject,
      kind: "managed",
      sourceRoot: null
    };
    const otherOriginal = independent ? thirdManaged : moved;
    const otherTarget = {
      ...otherOriginal,
      projectId: "second-pin-target",
      name: "Another managed pin target",
      rootPath: "/tmp/sidebar-rename-test/projects/second-pin-target",
      workspaceRoot: "/tmp/sidebar-rename-test/projects/second-pin-target"
    };
    let catalog: DesktopProjectSummary[] = [thirdManaged, secondProject, managed];
    const firstReceipt = deferred<void>();
    const secondReceipt = deferred<void>();
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn(async (projectId) => {
        const firstMove = projectId === managed.projectId;
        const target = firstMove ? moved : otherTarget;
        catalog = catalog.map((item) => (item.projectId === projectId ? target : item));
        await (firstMove ? firstReceipt : secondReceipt).promise;
        return target;
      }),
      getActiveTaskCanvasId: vi.fn(
        async (root) => catalog.find((item) => item.rootPath === root)?.activeCanvasId ?? null
      ),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: {
            ...graph,
            tasks: [{ ...graph.tasks[0], title: `Task at ${projectRoot}` }]
          }
        })
      )
    });
    bridgeState.api = api;
    const originalPins = [managed.projectId, thirdManaged.projectId, secondProject.projectId];
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={managed}
        initialPinnedProjectIds={originalPins}
      />
    );
    const output = screen.getByTestId("rename-project-state");
    const refresh = screen.getByRole("button", { name: "Refresh projects" });
    const loadCatalog = async (listedName: string) => {
      await userEvent.click(refresh);
      expect(await screen.findByRole("button", { name: listedName })).toBeVisible();
      await waitFor(() => expect(refresh).toBeEnabled());
    };
    const openBravo = async () => {
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      await waitFor(() => expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`));
    };
    const failConfirmation = async (receipt: typeof firstReceipt) => {
      const list = vi.mocked(api.listProjects);
      const before = list.mock.calls.length;
      list.mockRejectedValueOnce(new Error(confirmationError));
      await act(async () => receipt.resolve());
      expect(list).toHaveBeenCalledTimes(before + 1);
    };

    await waitFor(() => expect(output).toHaveTextContent(`Task at ${managed.rootPath}`));
    const editor = await openRename("project");
    await userEvent.clear(editor);
    await userEvent.type(editor, `${moved.name}{Enter}`);
    await openBravo();
    if (!independent) {
      await loadCatalog(moved.name);
      await failConfirmation(firstReceipt);
    }

    fireEvent.contextMenu(screen.getByRole("button", { name: otherOriginal.name }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Rename project" }));
    const secondEditor = screen.getByRole("textbox", { name: "Project name" });
    await userEvent.clear(secondEditor);
    await userEvent.type(secondEditor, `${otherTarget.name}{Enter}`);
    expect(api.renameProject).toHaveBeenLastCalledWith(otherOriginal.projectId, otherTarget.name);
    await openBravo();
    const bravoWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    const refreshedThird = { ...thirdManaged, name: "Third project in the latest catalog" };

    if (independent) {
      await loadCatalog(otherTarget.name);
      await failConfirmation(firstReceipt);
      await failConfirmation(secondReceipt);
    } else {
      await act(async () => secondReceipt.resolve());
      expect(screen.getByRole("button", { name: otherTarget.name })).toBeVisible();
      catalog = [refreshedThird, secondProject, moved];
    }
    const expected = independent
      ? [moved.projectId, otherTarget.projectId, secondProject.projectId]
      : originalPins;
    await loadCatalog(independent ? moved.name : refreshedThird.name);
    expect(output).toHaveTextContent(`"pinned":${JSON.stringify(expected)}`);
    expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`);
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(bravoWatch);
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(bravoWatch);
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
  });
}
