import {
  checkDesktopProjectDoctor,
  createProjectFromTaskCanvas,
  createTaskCanvas,
  desktopProjectRenameRequestSchema,
  duplicateTaskCanvas,
  readDesktopActiveTaskCanvasId,
  desktopProjectReadRequestSchema,
  desktopProjectReferenceSchema,
  desktopCanvasReferenceSchema,
  getCanvasGraphViewModel,
  getCanvasMapLayout,
  getDesktopProjectSnapshot,
  getDesktopRuntimeRefresh,
  getProjectExecutionPlan,
  getProjectOverview,
  getStatistics,
  getTodoGroups,
  initOrOpenProject,
  linkProjectSourceRoot,
  listPendingImportRecoveries,
  listProjects,
  openProject,
  readGlobalPrompt,
  readDesktopProjectPrompt,
  readDesktopProjectPromptPolicy,
  removeProject,
  removeTaskCanvas,
  renameProject,
  renameTaskCanvas,
  repairDesktopProjectDoctor,
  resetCanvasMapLayout,
  rollbackPendingImportRecovery,
  saveCanvasMapLayout,
  searchProject,
  searchProjectWithDiagnostics,
  selectTaskCanvas,
  unlinkProjectSourceRoot,
  updateGlobalPrompt,
  desktopProjectPromptRequestSchema,
  updateDesktopProjectPrompt,
  desktopProjectPromptPolicyRequestSchema,
  updateDesktopProjectPromptPolicy
} from "@planweave-ai/runtime";
import type { RuntimeBridgeHandlerMap } from "./runtimeBridgeHandlerTypes.js";
import { layoutBridgeValue } from "./runtimeBridgeLayout.js";

export const runtimeBridgeProjectHandlers = {
  listProjects: () => listProjects(),
  checkProjectDoctor: (_event, reference) => checkDesktopProjectDoctor(reference),
  repairProjectDoctor: (_event, reference, confirmation) =>
    repairDesktopProjectDoctor(reference, confirmation),
  openProject: (_event, input) => openProject(input),
  initOrOpenProject: (_event, rootPath) => initOrOpenProject(rootPath),
  removeProject: (_event, projectId) => removeProject(projectId),
  renameProject: async (_event, projectId, name, expectedIdentity) => {
    const request = desktopProjectRenameRequestSchema.parse({ projectId, name, expectedIdentity });
    return renameProject(request.projectId, request.name, request.expectedIdentity);
  },
  linkProjectSourceRoot: (_event, projectId, sourceRoot) =>
    linkProjectSourceRoot(projectId, sourceRoot),
  unlinkProjectSourceRoot: (_event, projectId) => unlinkProjectSourceRoot(projectId),
  createTaskCanvas: (_event, projectRoot, input) => createTaskCanvas(projectRoot, input),
  duplicateTaskCanvas: (_event, projectRoot, canvasId, input) =>
    duplicateTaskCanvas(projectRoot, canvasId, input),
  createProjectFromTaskCanvas: (_event, projectRoot, canvasId, input) =>
    createProjectFromTaskCanvas(projectRoot, canvasId, input),
  renameTaskCanvas: (_event, projectRoot, canvasId, name) =>
    renameTaskCanvas(projectRoot, canvasId, name),
  removeTaskCanvas: (_event, projectRoot, canvasId) => removeTaskCanvas(projectRoot, canvasId),
  selectTaskCanvas: (_event, projectRoot, canvasId, expectedIdentity) =>
    selectTaskCanvas(
      projectRoot,
      canvasId,
      desktopProjectReadRequestSchema.parse({ projectRoot, expectedIdentity }).expectedIdentity
    ),
  getActiveTaskCanvasId: async (_event, projectRoot, expectedIdentity) =>
    readDesktopActiveTaskCanvasId(
      projectRoot,
      desktopProjectReadRequestSchema.parse({ projectRoot, expectedIdentity }).expectedIdentity
    ),
  getProjectOverview: (_event, projectRoot) =>
    getProjectOverview(
      typeof projectRoot === "string"
        ? projectRoot
        : desktopProjectReferenceSchema.parse(projectRoot)
    ),
  getCanvasGraphViewModel: (_event, projectRoot) => getCanvasGraphViewModel(projectRoot),
  getCanvasMapLayout: (_event, projectRoot) => getCanvasMapLayout(projectRoot),
  // IPC payload is untrusted; runtime saveCanvasMapLayout parses with Zod.
  saveCanvasMapLayout: (_event, projectRoot: string, layout: unknown) =>
    saveCanvasMapLayout(projectRoot, layout),
  resetCanvasMapLayout: (_event, projectRoot) => resetCanvasMapLayout(projectRoot),
  getDesktopProjectSnapshot: async (_event, input, expectedIdentity) => {
    const ref = desktopCanvasReferenceSchema.parse(input);
    const snapshot = await getDesktopProjectSnapshot(
      ref,
      desktopProjectReadRequestSchema.parse({ projectRoot: ref.projectRoot, expectedIdentity })
        .expectedIdentity
    );
    return {
      ...snapshot,
      layout: snapshot.layout ? layoutBridgeValue(snapshot.layout) : null
    };
  },
  getDesktopRuntimeRefresh: (_event, ref) => getDesktopRuntimeRefresh(ref),
  getTodoGroups: (_event, projectRoot) => getTodoGroups(projectRoot),
  getProjectExecutionPlan: (_event, projectRoot) => getProjectExecutionPlan(projectRoot),
  readGlobalPrompt: () => readGlobalPrompt(),
  updateGlobalPrompt: (_event, markdown) => updateGlobalPrompt(markdown),
  readProjectPrompt: async (_event, projectRoot, expectedIdentity) =>
    readDesktopProjectPrompt(
      projectRoot,
      desktopProjectReadRequestSchema.parse({ projectRoot, expectedIdentity }).expectedIdentity
    ),
  updateProjectPrompt: async (_event, projectRoot, markdown, expectedIdentity) =>
    updateDesktopProjectPrompt(
      desktopProjectPromptRequestSchema.parse({ projectRoot, markdown, expectedIdentity })
    ),
  readProjectPromptPolicy: async (_event, projectRoot, expectedIdentity) =>
    readDesktopProjectPromptPolicy(
      projectRoot,
      desktopProjectReadRequestSchema.parse({ projectRoot, expectedIdentity }).expectedIdentity
    ),
  updateProjectPromptPolicy: async (_event, projectRoot, patch, expectedIdentity) =>
    updateDesktopProjectPromptPolicy(
      desktopProjectPromptPolicyRequestSchema.parse({ projectRoot, patch, expectedIdentity })
    ),
  listPendingImportRecoveries: (_event, projectRoot) => listPendingImportRecoveries(projectRoot),
  rollbackPendingImportRecovery: (_event, projectRoot, transactionId) =>
    rollbackPendingImportRecovery(projectRoot, transactionId),
  getStatistics: (_event, projectRoot) => getStatistics(projectRoot),
  searchProject: (_event, projectRoot, query, filters) =>
    searchProject(projectRoot, query, filters),
  searchProjectWithDiagnostics: (_event, projectRoot, query, filters) =>
    searchProjectWithDiagnostics(projectRoot, query, filters)
} satisfies Partial<RuntimeBridgeHandlerMap>;
