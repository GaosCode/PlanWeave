import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";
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

const managed: DesktopProjectSummary = {
  ...initialProject,
  kind: "managed",
  sourceRoot: null,
  rootPath: "/tmp/sidebar-rename-test/projects/P-001",
  workspaceRoot: "/tmp/sidebar-rename-test/projects/P-001",
  managedDirectoryIdentity: { dev: 1, ino: 11, birthtimeMs: 12345 }
};
const replacement: DesktopProjectSummary = {
  ...managed,
  name: "Replacement project",
  createdAt: "2026-12-11T00:00:00.000Z",
  managedDirectoryIdentity: { dev: 1, ino: 22, birthtimeMs: 23456 }
};
const moved: DesktopProjectSummary = {
  ...managed,
  projectId: "managed-renamed",
  name: "Moved original project",
  rootPath: "/tmp/sidebar-rename-test/projects/managed-renamed",
  workspaceRoot: "/tmp/sidebar-rename-test/projects/managed-renamed"
};

function projectButton(name: string) {
  return screen.getByRole("button", { name, exact: true });
}

function projectEditor() {
  return screen.getByRole("textbox", { name: "Project name" });
}

async function startRename(name: string) {
  fireEvent.contextMenu(projectButton(name));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Rename project" }));
  return projectEditor();
}

export function sidebarProjectRenameEditorScenarios({
  api,
  setCatalog,
  onError
}: {
  api: () => DesktopBridgeApi;
  setCatalog: (items: DesktopProjectSummary[]) => void;
  onError: (message: string | null) => void;
}) {
  const refreshCatalog = async () => {
    const reads = vi.mocked(api().listProjects).mock.calls.length;
    const refresh = projectButton("Refresh projects");
    fireEvent.click(refresh);
    await waitFor(() => expect(api().listProjects).toHaveBeenCalledTimes(reads + 1));
    await waitFor(() => expect(refresh).toBeEnabled());
  };

  it("still submits the captured project identity when a stale editor has not seen a replacement", async () => {
    const conflict =
      "Project was moved, removed, or replaced. Refresh the project list and start the rename again.";
    setCatalog([managed, secondProject]);
    render(<RenameSidebar onError={onError} initialSelection={secondProject} />);
    const editor = await openRename("project");
    await userEvent.clear(editor);
    await userEvent.type(editor, "Stale editor destination");
    setCatalog([
      { ...managed, managedDirectoryIdentity: replacement.managedDirectoryIdentity },
      secondProject
    ]);
    vi.mocked(api().renameProject).mockRejectedValueOnce(new Error(conflict));
    await userEvent.type(editor, "{Enter}");

    expect(api().renameProject).toHaveBeenCalledExactlyOnceWith(
      ...projectRenameArguments(managed, "Stale editor destination")
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(conflict);
    expect(editor).toHaveValue("Stale editor destination");
    expect(editor).not.toHaveAttribute("readonly");
  });

  it.each([
    "metadata",
    "physical directory"
  ] as const)("keeps the draft on refresh of the same project and retires it when the %s identity changes", async (identityChange) => {
    setCatalog([managed, secondProject]);
    render(<RenameSidebar onError={onError} initialSelection={secondProject} />);
    const editor = await openRename("project");
    await userEvent.clear(editor);
    await userEvent.type(editor, "In-progress draft");
    setCatalog([{ ...managed, managedDirectoryIdentity: undefined }, secondProject]);
    await refreshCatalog();
    expect(projectEditor()).toBe(editor);
    expect(editor).toHaveValue("In-progress draft");

    const current =
      identityChange === "metadata"
        ? replacement
        : {
            ...managed,
            name: replacement.name,
            managedDirectoryIdentity: replacement.managedDirectoryIdentity
          };
    setCatalog([current, secondProject]);
    await refreshCatalog();
    expect(editor).not.toBeInTheDocument();
    expect(projectButton(current.name)).toBeEnabled();
    expect(api().renameProject).not.toHaveBeenCalled();
  });

  it.each([
    "success delivered before refresh",
    "success followed by the original project returning",
    "success delayed",
    "failure delayed"
  ] as const)("leaves the replacement row usable and its new draft intact when the old rename has %s", async (settlement) => {
    const sourceReturns = settlement === "success followed by the original project returning";
    const alreadyCompleted = settlement === "success delivered before refresh" || sourceReturns;
    const reopened = sourceReturns ? managed : replacement;
    const started = deferred<void>();
    const delivery = deferred<void>();
    const targetSnapshot = deferred<void>();
    setCatalog([managed, secondProject, thirdProject]);
    vi.mocked(api().renameProject).mockImplementationOnce(async () => {
      if (settlement !== "failure delayed") setCatalog([moved, secondProject, thirdProject]);
      started.resolve();
      if (!alreadyCompleted) await delivery.promise;
      if (settlement === "failure delayed") throw new Error("Obsolete project rename failure");
      return moved;
    });
    vi.mocked(api().getDesktopProjectSnapshot).mockImplementation(async ({ projectRoot }) => {
      if (alreadyCompleted && projectRoot === moved.rootPath) await targetSnapshot.promise;
      return projectSnapshot({ graph: { ...graph, projectTitle: projectRoot } });
    });
    render(
      <RenameSidebar
        onError={onError}
        initialSelection={alreadyCompleted ? managed : secondProject}
      />
    );
    const output = screen.getByTestId("rename-project-state");
    await waitFor(() =>
      expect(output).toHaveTextContent(alreadyCompleted ? managed.rootPath : secondProject.rootPath)
    );
    const oldWatch = vi.mocked(api().watchPackageFiles).mock.lastCall?.[0];
    const oldEditor = await openRename("project");
    await userEvent.clear(oldEditor);
    await userEvent.type(oldEditor, `${moved.name}{Enter}`);
    await started.promise;
    if (alreadyCompleted) {
      await waitFor(() => expect(output).toHaveTextContent('"selected":"managed-renamed"'));
      expect(oldEditor).not.toBeInTheDocument();
      await act(async () => targetSnapshot.resolve());
      await waitFor(() => expect(output).toHaveTextContent(moved.rootPath));
      expect(projectButton(moved.name)).toBeVisible();
      expect(api().watchPackageFiles).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectRoot: moved.rootPath,
          workspaceRoot: moved.workspaceRoot,
          canvasId: "canvas-main"
        })
      );
      expect(api().unwatchPackageFiles).toHaveBeenCalledWith(oldWatch);
    }

    setCatalog([
      reopened,
      secondProject,
      sourceReturns || settlement === "failure delayed" ? thirdProject : moved
    ]);
    await refreshCatalog();
    expect(oldEditor).not.toBeInTheDocument();
    await userEvent.click(projectButton(reopened.name));
    await waitFor(() => expect(output).toHaveTextContent(reopened.rootPath));
    const replacementWatch = vi.mocked(api().watchPackageFiles).mock.lastCall?.[0];
    expect(replacementWatch).toMatchObject({
      projectRoot: reopened.rootPath,
      canvasId: "canvas-main"
    });
    const newEditor = await startRename(reopened.name);
    await userEvent.clear(newEditor);
    await userEvent.type(newEditor, "Replacement draft");

    if (!alreadyCompleted) await act(async () => delivery.resolve());
    expect(projectEditor()).toBe(newEditor);
    expect(newEditor).toHaveValue("Replacement draft");
    expect(newEditor).toBeEnabled();
    expect(newEditor).not.toHaveAttribute("readonly");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(api().watchPackageFiles).toHaveBeenLastCalledWith(replacementWatch);
    expect(api().unwatchPackageFiles).not.toHaveBeenCalledWith(replacementWatch);
    await userEvent.type(newEditor, "{Enter}");
    expect(api().renameProject).toHaveBeenLastCalledWith(
      ...projectRenameArguments(reopened, "Replacement draft")
    );
    expect(
      await screen.findByRole("button", { name: "Replacement draft", exact: true })
    ).toBeVisible();
  });

  it.each([
    "catalog",
    "snapshot"
  ] as const)("preserves the %s error after a persisted move and retires the old editor on healthy refresh", async (stage) => {
    setCatalog([managed, secondProject]);
    const error = `Current rename ${stage} failed`;
    vi.mocked(api().renameProject).mockImplementationOnce(async () => {
      setCatalog([moved, secondProject]);
      return moved;
    });
    render(<RenameSidebar onError={onError} initialSelection={managed} />);
    const output = screen.getByTestId("rename-project-state");
    await waitFor(() => expect(output).toHaveTextContent('"loading":false'));
    const oldEditor = await openRename("project");
    if (stage === "catalog") vi.mocked(api().listProjects).mockRejectedValueOnce(new Error(error));
    else vi.mocked(api().getDesktopProjectSnapshot).mockRejectedValueOnce(new Error(error));
    await userEvent.clear(oldEditor);
    await userEvent.type(oldEditor, `${moved.name}{Enter}`);
    expect(await screen.findByRole("alert")).toHaveTextContent(error);
    expect(api().renameProject).toHaveBeenCalledExactlyOnceWith(
      ...projectRenameArguments(managed, moved.name)
    );

    setCatalog([moved, secondProject, replacement]);
    await refreshCatalog();
    expect(screen.queryByRole("textbox", { name: "Project name" })).not.toBeInTheDocument();
    expect(projectButton(replacement.name)).toBeEnabled();
    expect(projectButton(moved.name)).toBeEnabled();
    await waitFor(() =>
      expect(api().watchPackageFiles).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectRoot: moved.rootPath, canvasId: "canvas-main" })
      )
    );
  });
}
