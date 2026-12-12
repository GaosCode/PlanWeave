import type { DesktopCanvasDiagnosticIssue, DesktopCanvasExecutionPolicy } from "./graphTypes.js";
import type { ProjectRootIdentity } from "../../fs/projectRootIdentity.js";

export type DesktopTaskCanvasSummary = {
  canvasId: string;
  name: string;
  packageDir: string | null;
  executionPolicy: DesktopCanvasExecutionPolicy | null;
  taskCount: number;
  missingPromptCount: number;
  diagnostics: DesktopCanvasDiagnosticIssue[];
  createdAt: string;
  updatedAt: string;
};

export type DesktopProjectSummary = {
  projectId: string;
  name: string;
  createdAt: string;
  kind: "external" | "managed";
  rootPath: string;
  sourceRoot: string | null;
  workspaceRoot: string;
  workspaceDirectoryIdentity?: NonNullable<ProjectRootIdentity>;
  managedDirectoryIdentity?: NonNullable<ProjectRootIdentity>;
  activeCanvasId: string | null;
  taskCanvases: DesktopTaskCanvasSummary[];
};
