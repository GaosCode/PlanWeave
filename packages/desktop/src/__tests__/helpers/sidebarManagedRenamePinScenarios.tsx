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
  projectRenameArguments,
  RenameSidebar,
  secondProject,
  thirdProject
} from "./sidebarRenameHarness";
import type { RenameBridgeState } from "./sidebarRenameScenarios";
import { sidebarProjectPinOwnershipScenarios } from "./sidebarProjectPinOwnershipScenarios";

const managed: DesktopProjectSummary = {
  ...initialProject,
  kind: "managed",
  sourceRoot: null,
  rootPath: `/tmp/sidebar-rename-test/projects/${initialProject.projectId}`,
  workspaceRoot: `/tmp/sidebar-rename-test/projects/${initialProject.projectId}`,
  managedDirectoryIdentity: { dev: 1, ino: 1, birthtimeMs: 100 }
};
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
  sidebarProjectPinOwnershipScenarios(bridgeState);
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
    "origin reused",
    "origin reused and unpinned",
    "origin reused and repinned",
    "origin reused and target unpinned",
    "origin reused and target unpinned after replacement repin",
    "target reused before confirmation",
    "target reused after an earlier refresh",
    "target reused and confirmation fails"
  ] as const)("keeps the current pin owner when %s", async (scenario) => {
    const reusesOrigin = scenario.startsWith("origin");
    const repinsOrigin = scenario.includes("repinned") || scenario.endsWith("replacement repin");
    const unpinsTarget = scenario.includes("target unpinned");
    const reuse = (item: DesktopProjectSummary) => ({
      ...item,
      createdAt: "2026-05-23T00:00:11.000Z"
    });
    const receipt = deferred<void>();
    const confirmation = deferred<void>();
    const unrelated = reuse(reusesOrigin ? managed : moved);
    const realOrigin = reusesOrigin
      ? moved
      : {
          ...moved,
          projectId: "real-origin",
          name: "Actual original project",
          rootPath: "/tmp/sidebar-rename-test/projects/real-origin",
          workspaceRoot: "/tmp/sidebar-rename-test/projects/real-origin"
        };
    const filler = {
      ...thirdProject,
      projectId: "other-project",
      name: "Another project",
      rootPath: "/tmp/other-project",
      workspaceRoot: "/tmp/other-project"
    };
    let catalog: DesktopProjectSummary[] = [thirdProject, secondProject, managed, filler];
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn(async () => {
        catalog = [thirdProject, secondProject, moved, filler];
        await receipt.promise;
        return moved;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        const item = catalog.find((project) => project.rootPath === root);
        if (!item) throw new Error(`No project at ${root}`);
        return item.activeCanvasId;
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
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={managed}
        initialPinnedProjectIds={[
          thirdProject.projectId,
          managed.projectId,
          secondProject.projectId
        ]}
      />
    );
    const output = screen.getByTestId("rename-project-state");
    const refresh = screen.getByRole("button", { name: "Refresh projects" });
    const refreshCatalog = async () => {
      await userEvent.click(refresh);
      await waitFor(() => expect(refresh).toBeEnabled());
      expect(screen.getByRole("button", { name: realOrigin.name })).toBeVisible();
      expect(screen.getByRole("button", { name: unrelated.name })).toBeVisible();
    };
    const pinMenu = async (project: DesktopProjectSummary, pinned: boolean) => {
      fireEvent.contextMenu(screen.getByRole("button", { name: project.name }));
      return await screen.findByRole("menuitem", {
        name: pinned ? "Unpin project" : "Pin project"
      });
    };
    const untouchedPins = [thirdProject.projectId, secondProject.projectId];
    await waitFor(() => expect(output).toHaveTextContent(`Task at ${managed.rootPath}`));
    const editor = await openRename("project");
    await userEvent.clear(editor);
    await userEvent.type(editor, `${moved.name}{Enter}`);
    expect(api.renameProject).toHaveBeenCalledExactlyOnceWith(
      ...projectRenameArguments(managed, moved.name)
    );
    if (reusesOrigin || scenario === "target reused and confirmation fails") {
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      await waitFor(() => expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`));
    }
    const watchBefore = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    catalog = [thirdProject, secondProject, realOrigin, unrelated];
    if (reusesOrigin || scenario === "target reused after an earlier refresh")
      await refreshCatalog();
    if (scenario === "origin reused and unpinned" || repinsOrigin) {
      await userEvent.click(await pinMenu(unrelated, false));
      await userEvent.click(await pinMenu(unrelated, true));
      if (repinsOrigin) await userEvent.click(await pinMenu(unrelated, false));
    }
    if (unpinsTarget) {
      await userEvent.click(await pinMenu(realOrigin, true));
    }

    if (
      scenario === "target reused before confirmation" ||
      scenario === "target reused and confirmation fails"
    ) {
      vi.mocked(api.listProjects).mockImplementationOnce(async () => {
        await confirmation.promise;
        if (scenario === "target reused and confirmation fails") throw new Error(confirmationError);
        return catalog;
      });
    }
    await act(async () => receipt.resolve());
    if (
      scenario === "target reused before confirmation" ||
      scenario === "target reused and confirmation fails"
    ) {
      expect(output).toHaveTextContent(
        `"pinned":${JSON.stringify([thirdProject.projectId, managed.projectId, secondProject.projectId])}`
      );
      await act(async () => confirmation.resolve());
    }
    if (scenario === "target reused and confirmation fails") await refreshCatalog();

    const expected = unpinsTarget
      ? untouchedPins
      : [thirdProject.projectId, realOrigin.projectId, secondProject.projectId];
    if (repinsOrigin) expected.push(unrelated.projectId);
    expect(output).toHaveTextContent(`"pinned":${JSON.stringify(expected)}`);
    expect(await pinMenu(realOrigin, !unpinsTarget)).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(await pinMenu(unrelated, repinsOrigin)).toBeVisible();
    if (reusesOrigin || scenario === "target reused and confirmation fails") {
      expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`);
      expect(api.watchPackageFiles).toHaveBeenLastCalledWith(watchBefore);
      expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(watchBefore);
    } else {
      expect(output).toHaveTextContent(`"selected":"${realOrigin.projectId}"`);
      expect(output).toHaveTextContent(`Task at ${realOrigin.rootPath}`);
      expect(api.watchPackageFiles).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectRoot: realOrigin.rootPath,
          workspaceRoot: realOrigin.workspaceRoot,
          canvasId: realOrigin.activeCanvasId
        })
      );
      expect(api.unwatchPackageFiles).toHaveBeenCalledWith(watchBefore);
      expect(api.watchPackageFiles).not.toHaveBeenCalledWith(
        expect.objectContaining({ projectRoot: moved.rootPath })
      );
    }
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
  });

  it.each([
    false,
    true
  ])("keeps same-ID rename receipts independent after replacement repin=%s", async (repin) => {
    const originalReceipt = deferred<void>();
    const replacementReceipt = deferred<void>();
    const replacement = { ...managed, createdAt: "2026-05-23T00:00:12.000Z" };
    const replacementMoved = {
      ...replacement,
      projectId: "renamed-replacement",
      name: "Renamed replacement project",
      rootPath: "/tmp/sidebar-rename-test/projects/renamed-replacement",
      workspaceRoot: "/tmp/sidebar-rename-test/projects/renamed-replacement"
    };
    let catalog: DesktopProjectSummary[] = [thirdProject, secondProject, managed];
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn(async (_projectId, _name, expected) => {
        if (expected?.createdAt === replacement.createdAt) {
          catalog = [moved, secondProject, replacementMoved];
          await replacementReceipt.promise;
          return replacementMoved;
        }
        catalog = [moved, secondProject, thirdProject];
        await originalReceipt.promise;
        return moved;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        const item = catalog.find((project) => project.rootPath === root);
        if (!item) throw new Error(`No project at ${root}`);
        return item.activeCanvasId;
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
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={managed}
        initialPinnedProjectIds={[managed.projectId, secondProject.projectId]}
      />
    );
    const output = screen.getByTestId("rename-project-state");
    const refresh = screen.getByRole("button", { name: "Refresh projects" });
    const expectPins = (ids: string[]) =>
      expect(output).toHaveTextContent(`"pinned":${JSON.stringify(ids)}`);
    const clickRename = async (name: string) => {
      const editor = await openRename("project");
      await userEvent.clear(editor);
      await userEvent.type(editor, `${name}{Enter}`);
    };
    const openBravo = async () => {
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      await waitFor(() => expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`));
    };
    const openReplacementMenu = () =>
      fireEvent.contextMenu(screen.getByRole("button", { name: replacement.name }));

    await waitFor(() => expect(output).toHaveTextContent(`Task at ${managed.rootPath}`));
    await clickRename(moved.name);
    await openBravo();
    catalog = [moved, secondProject, replacement];
    await userEvent.click(refresh);
    expect(await screen.findByRole("button", { name: moved.name })).toBeVisible();
    if (repin) {
      openReplacementMenu();
      await userEvent.click(await screen.findByRole("menuitem", { name: "Pin project" }));
    }
    await clickRename(replacementMoved.name);
    expect(api.renameProject).toHaveBeenLastCalledWith(
      ...projectRenameArguments(replacement, replacementMoved.name)
    );
    await openBravo();
    const bravoWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    await act(async () => replacementReceipt.resolve());
    const expected = [moved.projectId, secondProject.projectId];
    if (repin) expected.push(replacementMoved.projectId);
    expectPins(expected);
    await act(async () => originalReceipt.resolve());
    expectPins(expected);
    for (const [item, pinned] of [
      [moved, true],
      [replacementMoved, repin]
    ] as const) {
      fireEvent.contextMenu(screen.getByRole("button", { name: item.name }));
      expect(
        await screen.findByRole("menuitem", { name: pinned ? "Unpin project" : "Pin project" })
      ).toBeVisible();
      await userEvent.keyboard("{Escape}");
    }
    expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`);
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(bravoWatch);
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(bravoWatch);
  });

  it.each([
    "reverse",
    "ordered",
    "first receipt arrives while successor is pending",
    "user unpins the original",
    "user unpins the intermediate",
    "user pins then unpins the intermediate before the original receipt",
    "user unpins the intermediate then pins its replacement",
    "a different project reuses the intermediate",
    "the rename call itself moved a replacement intermediate",
    "a different project reuses the terminal",
    "a different project reuses the terminal after an ordered first receipt",
    "a different project reuses the terminal while the original and intermediate are pinned",
    "the terminal was already pinned"
  ] as const)("reconciles a committed managed rename chain when %s", async (scenario) => {
    const initial = managed;
    const intermediate = moved;
    const terminal = {
      ...intermediate,
      projectId: "pin-rename-final",
      name: "Managed pin terminal",
      rootPath: "/tmp/sidebar-rename-test/projects/pin-rename-final",
      workspaceRoot: "/tmp/sidebar-rename-test/projects/pin-rename-final"
    };
    const newCreation = "2026-05-23T00:00:01.000Z";
    const orderedReusedFinal =
      scenario === "a different project reuses the terminal after an ordered first receipt";
    const ordered =
      scenario === "ordered" || scenario === "user unpins the intermediate" || orderedReusedFinal;
    const pinsReplacement = scenario === "user unpins the intermediate then pins its replacement";
    const unpinsIntermediateBeforeReceipt =
      scenario === "user pins then unpins the intermediate before the original receipt" ||
      pinsReplacement;
    const unpins =
      scenario === "user unpins the original" ||
      scenario === "user unpins the intermediate" ||
      unpinsIntermediateBeforeReceipt;
    const reusedMid = scenario === "a different project reuses the intermediate";
    const reusedFinal = scenario === "a different project reuses the terminal";
    const pinnedIntermediate =
      scenario ===
      "a different project reuses the terminal while the original and intermediate are pinned";
    const replacedAtRename = scenario === "the rename call itself moved a replacement intermediate";
    const staysUnpinned =
      unpins ||
      reusedMid ||
      reusedFinal ||
      orderedReusedFinal ||
      pinnedIntermediate ||
      replacedAtRename;
    const firstReceipt = deferred<void>();
    const secondReceipt = deferred<void>();
    const filler = {
      ...thirdProject,
      projectId: "catalog-filler",
      name: "Catalog filler",
      rootPath: "/tmp/catalog-filler",
      workspaceRoot: "/tmp/catalog-filler"
    };
    const replacement = {
      ...intermediate,
      name: "Replacement intermediate",
      createdAt: newCreation
    };
    let catalog = [thirdProject, secondProject, initial, ...(pinsReplacement ? [filler] : [])];
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn(async (projectId) => {
        const first = projectId === initial.projectId;
        const source = catalog.find((item) => item.projectId === projectId);
        if (!source) throw new Error(`Cannot rename ${projectId}`);
        const target = first
          ? intermediate
          : { ...terminal, createdAt: replacedAtRename ? newCreation : source.createdAt };
        catalog = catalog.map((item) => (item === source ? target : item));
        await (first ? firstReceipt : secondReceipt).promise;
        return target;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        const project = catalog.find((item) => item.rootPath === root);
        if (!project) throw new Error(`Cannot read ${root}`);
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
    const initialPins = [thirdProject.projectId, initial.projectId, secondProject.projectId];
    if (scenario === "the terminal was already pinned") initialPins.push(terminal.projectId);
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={initial}
        initialPinnedProjectIds={initialPins}
      />
    );
    const output = screen.getByTestId("rename-project-state");
    const refresh = screen.getByRole("button", { name: "Refresh projects" });
    const openBravo = async () => {
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      await waitFor(() => expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`));
    };
    const refreshUntilListed = async (name: string) => {
      await userEvent.click(refresh);
      expect(await screen.findByRole("button", { name })).toBeVisible();
      await waitFor(() => expect(refresh).toBeEnabled());
    };
    const unpin = async (name: string) => {
      fireEvent.contextMenu(screen.getByRole("button", { name }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Unpin project" }));
    };

    await waitFor(() => expect(output).toHaveTextContent(`Task at ${initial.rootPath}`));
    const firstEditor = await openRename("project");
    await userEvent.clear(firstEditor);
    await userEvent.type(firstEditor, `${intermediate.name}{Enter}`);
    await openBravo();
    if (ordered) {
      await act(async () => firstReceipt.resolve());
      expect(output).toHaveTextContent(
        `"pinned":${JSON.stringify([thirdProject.projectId, intermediate.projectId, secondProject.projectId])}`
      );
    }
    if (scenario === "user unpins the original") await unpin(initial.name);
    const secondSource = reusedMid ? { ...intermediate, createdAt: newCreation } : intermediate;
    if (reusedMid) catalog = [thirdProject, secondProject, secondSource];
    await refreshUntilListed(intermediate.name);
    if (scenario === "user unpins the intermediate") await unpin(intermediate.name);
    if (unpinsIntermediateBeforeReceipt) {
      await unpin(intermediate.name);
      fireEvent.contextMenu(screen.getByRole("button", { name: intermediate.name }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Pin project" }));
      await unpin(intermediate.name);
      expect(output).toHaveTextContent(
        `"pinned":${JSON.stringify([thirdProject.projectId, secondProject.projectId])}`
      );
    }
    if (pinnedIntermediate) {
      await unpin(intermediate.name);
      fireEvent.contextMenu(screen.getByRole("button", { name: intermediate.name }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Pin project" }));
    }

    fireEvent.contextMenu(screen.getByRole("button", { name: intermediate.name }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Rename project" }));
    const nextEditor = screen.getByRole("textbox", { name: "Project name" });
    await userEvent.clear(nextEditor);
    await userEvent.type(nextEditor, `${terminal.name}{Enter}`);
    expect(api.renameProject).toHaveBeenLastCalledWith(
      ...projectRenameArguments(secondSource, terminal.name)
    );
    const previousWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    await openBravo();
    if (pinsReplacement)
      await waitFor(() =>
        expect(vi.mocked(api.watchPackageFiles).mock.lastCall?.[0]).not.toEqual(previousWatch)
      );
    const bravoWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    if (pinsReplacement) {
      catalog = catalog.map((item) => (item === filler ? replacement : item));
      await refreshUntilListed(terminal.name);
      await act(async () => secondReceipt.resolve());
      expect(await screen.findByRole("button", { name: replacement.name })).toBeVisible();
      fireEvent.contextMenu(screen.getByRole("button", { name: replacement.name }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Pin project" }));
    }
    if (scenario === "first receipt arrives while successor is pending") {
      await act(async () => firstReceipt.resolve());
      expect(output).toHaveTextContent(
        `"pinned":${JSON.stringify([thirdProject.projectId, terminal.projectId, secondProject.projectId])}`
      );
    }
    if (orderedReusedFinal || pinnedIntermediate)
      catalog = [thirdProject, secondProject, { ...terminal, createdAt: newCreation }];
    if (!pinsReplacement) await act(async () => secondReceipt.resolve());
    if (reusedFinal) {
      catalog = [thirdProject, secondProject, { ...terminal, createdAt: newCreation }];
      await refreshUntilListed(terminal.name);
    }
    if (!ordered && scenario !== "first receipt arrives while successor is pending")
      await act(async () => firstReceipt.resolve());

    const expected = staysUnpinned
      ? [
          thirdProject.projectId,
          secondProject.projectId,
          ...(pinsReplacement ? [intermediate.projectId] : [])
        ]
      : [thirdProject.projectId, terminal.projectId, secondProject.projectId];
    expect(output).toHaveTextContent(`"pinned":${JSON.stringify(expected)}`);
    const latestThird = { ...thirdProject, name: "Unrelated project from final catalog" };
    catalog = catalog.map((item) => (item === thirdProject ? latestThird : item));
    await refreshUntilListed(latestThird.name);
    expect(output).toHaveTextContent(`"pinned":${JSON.stringify(expected)}`);
    expect(output).toHaveTextContent(`"selected":"${secondProject.projectId}"`);
    expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`);
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(bravoWatch);
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(bravoWatch);
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
    if (pinsReplacement) {
      fireEvent.contextMenu(screen.getByRole("button", { name: replacement.name }));
      expect(await screen.findByRole("menuitem", { name: "Unpin project" })).toBeVisible();
      await userEvent.keyboard("{Escape}");
    }
    fireEvent.contextMenu(screen.getByRole("button", { name: terminal.name }));
    expect(
      await screen.findByRole("menuitem", {
        name: staysUnpinned ? "Pin project" : "Unpin project"
      })
    ).toBeVisible();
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
    expect(api.renameProject).toHaveBeenCalledExactlyOnceWith(
      ...projectRenameArguments(managed, moved.name)
    );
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
    const pinsBeforeConfirmation = unpins
      ? [thirdProject.projectId]
      : [managed.projectId, thirdProject.projectId];
    expectPins(pinsBeforeConfirmation);

    const refresh = screen.getByRole("button", { name: "Refresh projects" });
    await userEvent.click(refresh);
    expect(await screen.findByRole("button", { name: moved.name })).toBeVisible();
    await waitFor(() => expect(refresh).toBeEnabled());
    const confirmedPins = unpins
      ? [thirdProject.projectId]
      : [moved.projectId, thirdProject.projectId];
    expectPins(confirmedPins);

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
        : homeChanged
          ? {
              ...moved,
              rootPath: `/tmp/sidebar-rename-test/other-home/projects/${moved.projectId}`,
              workspaceRoot: `/tmp/sidebar-rename-test/other-home/projects/${moved.projectId}`
            }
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
    const expectedPins = movesPin ? confirmedPins : [thirdProject.projectId];
    expectPins(expectedPins);
    if (refreshFirst) {
      await act(async () => confirmationDelivery.resolve());
      expectPins(expectedPins);
    }
    if (wrongId || wrongWorkspace) {
      catalog = [latestThird, secondProject, moved];
      await userEvent.click(refresh);
      await waitFor(() => expect(refresh).toBeEnabled());
      expectPins(confirmedPins);
    }
    fireEvent.contextMenu(screen.getByRole("button", { name: moved.name }));
    expect(
      await screen.findByRole("menuitem", {
        name: movesPin || wrongId || wrongWorkspace ? "Unpin project" : "Pin project"
      })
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
      createdAt: "2026-05-23T00:00:02.000Z",
      kind: "managed",
      sourceRoot: null,
      rootPath: `/tmp/sidebar-rename-test/projects/${thirdProject.projectId}`,
      workspaceRoot: `/tmp/sidebar-rename-test/projects/${thirdProject.projectId}`,
      managedDirectoryIdentity: { dev: 1, ino: 8, birthtimeMs: 101 }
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
    expect(api.renameProject).toHaveBeenLastCalledWith(
      ...projectRenameArguments(otherOriginal, otherTarget.name)
    );
    await openBravo();
    const bravoWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    const refreshedThird = { ...thirdManaged, name: "Third project in the latest catalog" };

    if (independent) {
      await loadCatalog(otherTarget.name);
      await failConfirmation(firstReceipt);
      await failConfirmation(secondReceipt);
    } else {
      catalog = [refreshedThird, secondProject, moved];
      await act(async () => secondReceipt.resolve());
      expect(screen.getByRole("button", { name: moved.name })).toBeVisible();
      expect(screen.queryByRole("button", { name: otherTarget.name })).toBeNull();
    }
    const expected = independent
      ? [moved.projectId, otherTarget.projectId, secondProject.projectId]
      : [moved.projectId, thirdManaged.projectId, secondProject.projectId];
    await loadCatalog(independent ? moved.name : refreshedThird.name);
    expect(output).toHaveTextContent(`"pinned":${JSON.stringify(expected)}`);
    expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`);
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(bravoWatch);
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(bravoWatch);
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
  });
}
