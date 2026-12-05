import { render, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";
import type { ProjectWorkspaceValue } from "../../renderer/ProjectWorkspaceProvider";
import { project, projectSnapshot } from "./desktopProjectFixtures";
import { bridges, ProviderHarness, workspaceSettings } from "./projectWorkspaceProviderHarness";

const defaultCanvas = { ...project.taskCanvases[0]!, canvasId: "default" };
export const source = { ...project, taskCanvases: [defaultCanvas, ...project.taskCanvases] };
export const restored = { ...source, activeCanvasId: "default" };
export const other = {
  ...project,
  projectId: "P-002",
  rootPath: "/tmp/other",
  workspaceRoot: "/tmp/other"
};

export async function mountHistory(showGraph = false) {
  let current!: ProjectWorkspaceValue;
  const error = vi.fn();
  bridges.desktop.target.listProjects = vi.fn().mockResolvedValue([source, other]);
  bridges.desktop.target.getActiveTaskCanvasId = vi
    .fn()
    .mockImplementation((root: string) =>
      root === source.rootPath ? source.activeCanvasId : other.activeCanvasId
    );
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
