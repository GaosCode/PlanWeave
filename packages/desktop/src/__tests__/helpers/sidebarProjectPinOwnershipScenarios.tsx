import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { defaultDesktopSettings, mergeDesktopSettings } from "../../shared/desktopSettings";
import type { DesktopProjectPin } from "../../shared/desktopProjectPins";
import { createDesktopBridgeMock, projectOverviewMock } from "../desktopBridgeMock";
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

const registry = "/tmp/sidebar-rename-test/projects";
const original: DesktopProjectSummary = {
  ...initialProject,
  kind: "managed",
  sourceRoot: null,
  rootPath: `${registry}/${initialProject.projectId}`,
  workspaceRoot: `${registry}/${initialProject.projectId}`,
  managedDirectoryIdentity: { dev: 1, ino: 1, birthtimeMs: 100 }
};
const intermediate: DesktopProjectSummary = {
  ...original,
  projectId: "managed-intermediate",
  name: "Managed intermediate",
  rootPath: `${registry}/managed-intermediate`,
  workspaceRoot: `${registry}/managed-intermediate`
};
const terminal: DesktopProjectSummary = {
  ...original,
  projectId: "managed-terminal",
  name: "Managed terminal",
  rootPath: `${registry}/managed-terminal`,
  workspaceRoot: `${registry}/managed-terminal`
};
const sourceReplacement = {
  ...original,
  name: "Independent old-name project",
  createdAt: "2026-12-11T00:00:01.000Z",
  managedDirectoryIdentity: { dev: 1, ino: 2, birthtimeMs: 200 }
};
const targetReplacement = {
  ...intermediate,
  name: "Independent target project",
  createdAt: "2026-12-11T00:00:02.000Z",
  managedDirectoryIdentity: { dev: 1, ino: 3, birthtimeMs: 300 }
};

function readPins(output: HTMLElement): { pinned: string[]; projectPins: DesktopProjectPin[] } {
  return JSON.parse(output.textContent ?? "");
}

async function expectPinMenu(project: DesktopProjectSummary, pinned: boolean) {
  fireEvent.contextMenu(await screen.findByRole("button", { name: project.name, exact: true }));
  expect(
    await screen.findByRole("menuitem", { name: pinned ? "Unpin project" : "Pin project" })
  ).toBeVisible();
  await userEvent.keyboard("{Escape}");
}

export function sidebarProjectPinOwnershipScenarios(bridgeState: RenameBridgeState) {
  it.each([
    "vacant",
    "copy",
    "missing",
    "ambiguous",
    "opened B"
  ])("refreshes the physically selected managed project after an external move: %s", async (scenario) => {
    const owner = { ...terminal, activeCanvasId: "canvas-other" };
    const copy = {
      ...intermediate,
      managedDirectoryIdentity: targetReplacement.managedDirectoryIdentity
    };
    const read = deferred<void>();
    let catalog: DesktopProjectSummary[] = [thirdProject, secondProject, intermediate];
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        if (root === owner.rootPath && scenario === "opened B") await read.promise;
        return catalog.find((project) => project.rootPath === root)?.activeCanvasId ?? null;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: { ...graph, tasks: [{ ...graph.tasks[0], title: `Task at ${projectRoot}` }] }
        })
      )
    });
    bridgeState.api = api;
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={intermediate}
        initialPinnedProjectIds={[intermediate.projectId]}
      />
    );
    const output = screen.getByTestId("rename-project-state");
    await waitFor(() => expect(output).toHaveTextContent(`Task at ${intermediate.rootPath}`));
    const previous = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    expect(previous?.projectRoot).toBe(intermediate.rootPath);
    catalog = [thirdProject, secondProject];
    if (scenario !== "missing") catalog.push(owner);
    if (scenario === "copy") catalog.push(copy);
    if (scenario === "ambiguous") catalog.push(original);
    const refresh = screen.getByRole("button", { name: "Refresh projects" });
    await userEvent.click(refresh);
    if (scenario === "opened B") {
      expect(api.getActiveTaskCanvasId).toHaveBeenCalledWith(
        owner.rootPath,
        projectInstanceIdentity(owner)
      );
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      await waitFor(() => expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`));
      await act(async () => read.resolve());
    }
    await waitFor(() => expect(refresh).toBeEnabled());
    expect(api.unwatchPackageFiles).toHaveBeenCalledWith(previous);
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
    if (scenario === "missing" || scenario === "ambiguous") {
      expect(output).not.toHaveTextContent('"selected":');
      expect(output).toHaveTextContent('"task":null');
      expect(readPins(output).pinned).toEqual([]);
      expect(api.watchPackageFiles).toHaveBeenCalledTimes(1);
      return;
    }
    const selected = scenario === "opened B" ? secondProject : owner;
    expect(output).toHaveTextContent(`"selected":"${selected.projectId}"`);
    expect(output).toHaveTextContent(`"canvas":"${selected.activeCanvasId}"`);
    expect(output).toHaveTextContent(`Task at ${selected.rootPath}`);
    expect(api.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectRoot: selected.rootPath,
        workspaceRoot: selected.workspaceRoot,
        canvasId: selected.activeCanvasId
      })
    );
    if (scenario !== "opened B") expect(readPins(output).pinned).toEqual([owner.projectId]);
  });

  it.each([
    "only the source is reused",
    "both are reused before the first receipt",
    "the source is reused after the first receipt"
  ] as const)("assigns each project pin to its owner when %s", async (scenario) => {
    const usesBoth = scenario !== "only the source is reused";
    const sourceArrivesLate = scenario === "the source is reused after the first receipt";
    const owner = usesBoth ? terminal : intermediate;
    const renameReceipt = deferred<void>();
    let catalog = [original, secondProject, thirdProject];
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn(async () => {
        catalog = [intermediate, secondProject, thirdProject];
        await renameReceipt.promise;
        return intermediate;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        const project = catalog.find((item) => item.rootPath === root);
        if (!project) throw new Error(`Cannot open project at ${root}`);
        return project.activeCanvasId;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) =>
        projectSnapshot({
          graph: { ...graph, tasks: [{ ...graph.tasks[0], title: `Task at ${projectRoot}` }] }
        })
      )
    });
    bridgeState.api = api;
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={original}
        initialPinnedProjectIds={[thirdProject.projectId, original.projectId]}
      />
    );
    const output = screen.getByTestId("rename-project-state");
    const projectButton = (project: DesktopProjectSummary) =>
      screen.getByRole("button", { name: project.name, exact: true });
    const checkMenu = async (project: DesktopProjectSummary, label: string) => {
      fireEvent.contextMenu(projectButton(project));
      expect(await screen.findByRole("menuitem", { name: label })).toBeVisible();
      await userEvent.keyboard("{Escape}");
    };
    const refresh = async () => {
      const button = screen.getByRole("button", { name: "Refresh projects" });
      await userEvent.click(button);
      await waitFor(() => expect(button).toBeEnabled());
    };
    try {
      await waitFor(() => expect(output).toHaveTextContent(`Task at ${original.rootPath}`));
      const editor = await openRename("project");
      await userEvent.clear(editor);
      await userEvent.type(editor, `${intermediate.name}{Enter}`);
      await userEvent.click(projectButton(secondProject));
      await waitFor(() => expect(output).toHaveTextContent(`Task at ${secondProject.rootPath}`));
      const watch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
      catalog = [
        owner,
        secondProject,
        thirdProject,
        ...(usesBoth ? [targetReplacement] : []),
        ...(!sourceArrivesLate ? [sourceReplacement] : [])
      ];
      if (sourceArrivesLate) {
        await act(async () => renameReceipt.resolve());
        catalog = [...catalog, sourceReplacement];
      }
      await refresh();
      expect(output).toHaveTextContent(
        `"pinned":${JSON.stringify([thirdProject.projectId, owner.projectId])}`
      );
      await checkMenu(sourceReplacement, "Pin project");
      if (usesBoth) await checkMenu(targetReplacement, "Pin project");
      await checkMenu(owner, "Unpin project");
      expect(
        projectButton(thirdProject).compareDocumentPosition(projectButton(owner)) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(
        projectButton(owner).compareDocumentPosition(projectButton(sourceReplacement)) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      fireEvent.contextMenu(projectButton(sourceReplacement));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Pin project" }));
      expect(output).toHaveTextContent(
        `"pinned":${JSON.stringify([thirdProject.projectId, owner.projectId, original.projectId])}`
      );
      await checkMenu(owner, "Unpin project");
      fireEvent.contextMenu(projectButton(sourceReplacement));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Unpin project" }));
      await act(async () => renameReceipt.resolve());
      await refresh();
      await checkMenu(sourceReplacement, "Pin project");
      await checkMenu(owner, "Unpin project");
      expect(output).toHaveTextContent(
        `"pinned":${JSON.stringify([thirdProject.projectId, owner.projectId])}`
      );
      expect(vi.mocked(api.watchPackageFiles).mock.lastCall?.[0]).toEqual(watch);
    } finally {
      renameReceipt.resolve();
    }
  });

  it("restores pin ownership from saved entries after a remount while the rename response is pending", async () => {
    const receipt = deferred<void>();
    let catalog = [original, thirdProject, secondProject];
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => catalog),
      renameProject: vi.fn(async () => {
        catalog = [intermediate, thirdProject, secondProject, sourceReplacement];
        await receipt.promise;
        return intermediate;
      })
    });
    bridgeState.api = api;
    const onError = vi.fn();
    const firstWindow = render(
      <RenameSidebar
        onError={onError}
        initialSelection={original}
        initialPinnedProjectIds={[thirdProject.projectId, original.projectId]}
      />
    );
    await expectPinMenu(original, true);
    const editor = await openRename("project");
    await userEvent.clear(editor);
    await userEvent.type(editor, `${intermediate.name}{Enter}`);
    expect(api.renameProject).toHaveBeenCalledOnce();
    const persisted = readPins(screen.getByTestId("rename-project-state"));
    expect(persisted.projectPins[1]).toMatchObject({
      projectId: original.projectId,
      managedDirectoryIdentity: original.managedDirectoryIdentity
    });
    firstWindow.unmount();

    render(
      <RenameSidebar
        onError={onError}
        initialSelection={original}
        targetProjectId={secondProject.projectId}
        initialPinnedProjectIds={persisted.pinned}
        initialProjectPins={persisted.projectPins}
      />
    );
    await screen.findByRole("button", { name: intermediate.name });
    await expectPinMenu(intermediate, true);
    await expectPinMenu(sourceReplacement, false);
    expect(readPins(screen.getByTestId("rename-project-state")).pinned).toEqual([
      thirdProject.projectId,
      intermediate.projectId
    ]);
    await act(async () => receipt.resolve());
    await expectPinMenu(intermediate, true);
    await expectPinMenu(sourceReplacement, false);
  });

  it("keeps a missing pin dormant when other managed projects share the same timestamp", async () => {
    const sameId = { ...sourceReplacement, createdAt: original.createdAt };
    const twin = { ...targetReplacement, createdAt: original.createdAt };
    let catalog = [original, twin, secondProject];
    bridgeState.api = createDesktopBridgeMock({ listProjects: vi.fn(async () => catalog) });
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={original}
        initialPinnedProjectIds={[original.projectId]}
      />
    );
    await expectPinMenu(original, true);
    const refresh = screen.getByRole("button", { name: "Refresh projects" });

    catalog = [sameId, twin, secondProject];
    await userEvent.click(refresh);
    await waitFor(() => expect(refresh).toBeEnabled());
    await expectPinMenu(sameId, false);
    await expectPinMenu(twin, false);
    catalog = [twin, secondProject];
    await userEvent.click(refresh);
    await waitFor(() => expect(refresh).toBeEnabled());
    await expectPinMenu(twin, false);
    expect(readPins(screen.getByTestId("rename-project-state"))).toMatchObject({
      pinned: [],
      projectPins: [
        {
          available: false,
          projectId: original.projectId,
          managedDirectoryIdentity: original.managedDirectoryIdentity
        }
      ]
    });
  });

  it.each([
    "missing from the first catalog",
    "late initial catalog from another Home"
  ] as const)("does not attach a legacy pin when the project is %s", async (scenario) => {
    const changesHome = scenario === "late initial catalog from another Home";
    const firstList = deferred<DesktopProjectSummary[]>();
    const listProjects = vi.fn(async () => [sourceReplacement, secondProject]);
    listProjects.mockImplementationOnce(() =>
      changesHome ? firstList.promise : Promise.resolve([secondProject])
    );
    bridgeState.api = createDesktopBridgeMock({ listProjects });
    const onError = vi.fn();
    const view = render(
      <RenameSidebar
        onError={onError}
        targetProjectId={secondProject.projectId}
        initialPinnedProjectIds={[original.projectId]}
      />
    );
    await waitFor(() => expect(listProjects).toHaveBeenCalledOnce());
    if (changesHome) {
      view.rerender(
        <RenameSidebar
          home="/tmp/changed-pin-home"
          onError={onError}
          targetProjectId={secondProject.projectId}
          initialPinnedProjectIds={[original.projectId]}
        />
      );
      await screen.findByRole("button", { name: sourceReplacement.name });
      await act(async () => firstList.resolve([original]));
    } else {
      await screen.findByRole("button", { name: secondProject.name });
      await userEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
      await screen.findByRole("button", { name: sourceReplacement.name });
    }
    await expectPinMenu(sourceReplacement, false);
    expect(readPins(screen.getByTestId("rename-project-state"))).toMatchObject({
      pinned: [],
      projectPins: [{ status: "unbound", home: "/tmp/sidebar-rename-test" }]
    });
  });

  it("allows pinning a newly opened row before another catalog read", async () => {
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => [secondProject]),
      chooseProjectFolder: vi.fn(async () => original.rootPath),
      getProjectOverview: projectOverviewMock(() => [original, secondProject]),
      getActiveTaskCanvasId: vi.fn(async () => original.activeCanvasId),
      initOrOpenProject: vi.fn(async () => original)
    });
    bridgeState.api = api;
    render(<RenameSidebar onError={vi.fn()} targetProjectId={secondProject.projectId} />);
    await screen.findByRole("button", { name: secondProject.name });
    await userEvent.click(screen.getByRole("button", { name: "Add code project" }));
    fireEvent.contextMenu(await screen.findByRole("button", { name: original.name, exact: true }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Pin project" }));
    await expectPinMenu(original, true);
    expect(api.listProjects).toHaveBeenCalledOnce();
  });

  it("preserves exact pinning without filesystem identity and does not infer a move", async () => {
    const withoutProof = { ...original, managedDirectoryIdentity: undefined };
    const unverifiable = { ...intermediate, managedDirectoryIdentity: undefined };
    let catalog = [withoutProof, secondProject];
    bridgeState.api = createDesktopBridgeMock({ listProjects: vi.fn(async () => catalog) });
    render(<RenameSidebar onError={vi.fn()} initialSelection={withoutProof} />);
    fireEvent.contextMenu(
      await screen.findByRole("button", { name: withoutProof.name, exact: true })
    );
    await userEvent.click(await screen.findByRole("menuitem", { name: "Pin project" }));
    await expectPinMenu(withoutProof, true);
    catalog = [unverifiable, secondProject];
    await userEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
    await screen.findByRole("button", { name: unverifiable.name });
    await expectPinMenu(unverifiable, false);
    expect(readPins(screen.getByTestId("rename-project-state")).pinned).toEqual([]);
  });

  it.each([
    "legacy binding fails",
    "explicit pin is still saving"
  ] as const)("waits for a durable pin before allowing a rename when %s", async (scenario) => {
    const fails = scenario === "legacy binding fails";
    const home = "/tmp/sidebar-rename-test";
    let stored = mergeDesktopSettings(defaultDesktopSettings, {
      planweaveHome: home,
      pinnedProjectIds: fails ? [original.projectId] : []
    });
    const pinWrite = deferred<void>();
    let pinWrites = 0;
    const rename = vi.fn(async () => intermediate);
    bridgeState.api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => [original, secondProject]),
      renameProject: rename
    });
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={original}
        settingsApi={{
          getDesktopSettings: async () => stored,
          saveDesktopSettings: async (patch) => {
            if (patch.projectPins && ++pinWrites === 1) await pinWrite.promise;
            stored = mergeDesktopSettings(stored, patch);
            return stored;
          },
          migrateLegacyDesktopSettings: async () => stored,
          onAgentHostChanged: () => () => undefined
        }}
      />
    );
    await screen.findByRole("button", { name: original.name, exact: true });
    if (!fails) {
      fireEvent.contextMenu(screen.getByRole("button", { name: original.name, exact: true }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Pin project" }));
    }
    const editor = await openRename("project");
    await userEvent.clear(editor);
    await userEvent.type(editor, `${intermediate.name}{Enter}`);
    expect(rename).not.toHaveBeenCalled();
    expect(editor).toHaveAttribute("readonly");
    if (fails) {
      await act(async () => pinWrite.reject(new Error("Disk refused the pin write")));
      expect(await screen.findByRole("alert")).toHaveTextContent("Disk refused the pin write");
      expect(rename).not.toHaveBeenCalled();
      await userEvent.type(editor, "{Enter}");
      expect(pinWrites).toBe(2);
    } else {
      await act(async () => pinWrite.resolve());
    }
    await waitFor(() => expect(rename).toHaveBeenCalledOnce());
    expect(stored.projectPins).toEqual([
      expect.objectContaining({
        status: "bound",
        projectId: original.projectId,
        managedDirectoryIdentity: original.managedDirectoryIdentity
      })
    ]);
  });
}
