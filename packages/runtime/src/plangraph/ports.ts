import type { LayoutChange } from "../desktop/layoutPublication.js";
import type {
  PlanGraphCommand,
  RemoveTaskCommand,
  PlanGraphAffectedRefs,
  PlanGraphCommandDiagnostic,
  ProjectGraphCommand,
  AddTaskDependencyCommand,
  ReconnectTaskDependencyCommand,
  RemoveTaskDependencyCommand,
  UpdateBlockPromptCommand,
  UpdateTaskPromptCommand,
  UpdateBlockFieldsCommand,
  UpdateTaskFieldsCommand
} from "./commands.js";
import type { PlanGraph } from "./domain/types.js";
import type { PlanPackageGraphMutation } from "../graph/mutation.js";
import type { PackageWorkspaceRef, PlanPackageManifest, ProjectWorkspace } from "../types.js";
import type { ProjectGraphSource } from "../projectGraph/types.js";
import type { LoadedPlanGraphPackage, PlanGraphPackageSnapshot } from "./packageRepository.js";
import type { UpdateLayoutCommand } from "./commands.js";

export type LoadPlanGraphResult = {
  graph: PlanGraph;
  packageDir: string;
};

export type PlanGraphIndexStore = {
  rebuild(options?: { clearHistory?: boolean }): Promise<PlanGraph>;
  indexChangedPaths(
    paths: string[],
    options?: { clearHistory?: boolean; snapshot?: PlanGraphPackageSnapshot }
  ): Promise<PlanGraph>;
  load(): Promise<PlanGraph | null>;
  getProjectionVersion(
    projectionName: string,
    cacheKey: string
  ): Promise<PlanGraphProjectionVersion | null>;
  setProjectionVersion(projection: PlanGraphProjectionVersion): Promise<void>;
  clearProjectionVersions(): Promise<void>;
};

export type PlanGraphProjectionVersion = {
  projectionName: string;
  graphVersion: string;
  projectionVersion: string;
  cacheKey: string;
  updatedAt: string;
};

export type CanvasOperationHistoryWrite = {
  indexPath?: string;
  changesHistory: boolean;
  transaction?: (publish: () => void) => void;
  layout?: {
    path: string;
    prepare: (
      manifest: PlanPackageManifest
    ) => Promise<{ value: unknown; reconcile: () => unknown } | null>;
  };
};

export type PlanGraphPackageRepository = {
  load(projectRoot: PackageWorkspaceRef): Promise<LoadedPlanGraphPackage>;
  commit(options: {
    projectRoot: PackageWorkspaceRef;
    mutation: PlanPackageGraphMutation;
    fieldHistory?: { restoreManifestText?: string };
    beforeWrite?: (
      manifest: PlanPackageManifest,
      sourceText: string | undefined,
      effects: PlanPackageGraphMutation["sideEffects"]
    ) => Promise<PlanGraphCommandDiagnostic | undefined>;
    history?: CanvasOperationHistoryWrite;
  }): Promise<PlanGraphCommandDiagnostic[]>;
  packageFilePath(loaded: LoadedPlanGraphPackage, packagePath: string): string;
};

export type PlanGraphOperationLogEntry = {
  layoutChange?: LayoutChange;
  id: number;
  workspaceRef: PackageWorkspaceRef;
  graphVersionBefore: string;
  graphVersionAfter: string;
  command: PlanGraphCommand;
  inverse: PlanGraphCommand | PlanGraphCommand[];
  affected: PlanGraphAffectedRefs;
  createdAt: string;
  undoneAt: string | null;
  edgeRestoreIndex?: number;
  sourceManifestText?: string;
};

export type ProjectGraphHistoryChange = Pick<
  PlanGraphOperationLogEntry,
  "id" | "graphVersionBefore" | "graphVersionAfter" | "undoneAt"
> & {
  replacement:
    | (Pick<PlanGraphOperationLogEntry, "graphVersionBefore" | "graphVersionAfter" | "command"> & {
        replayDirection?: "undo" | "redo";
      })
    | null;
};

export type ProjectGraphHistoryCleanup = {
  graphVersionAfter: string;
  changes: ProjectGraphHistoryChange[];
  replay?: {
    graphVersionBefore: string;
    cursorId: number;
    operationId: number;
    canvasWorkspace?: ProjectWorkspace;
    projectGraphVersion?: string;
  };
};

export type CanvasDependencyReplayCommand =
  | AddTaskDependencyCommand
  | RemoveTaskDependencyCommand
  | ReconnectTaskDependencyCommand;

export type CanvasFieldEditCommand = UpdateTaskFieldsCommand | UpdateBlockFieldsCommand;
export type CanvasGraphEditCommand =
  | CanvasDependencyReplayCommand
  | CanvasFieldEditCommand
  | UpdateTaskPromptCommand
  | UpdateBlockPromptCommand;

export type CanvasGraphEditInverse = CanvasGraphEditCommand | CanvasFieldEditCommand[];

export type ProjectGraphHistorySettlement =
  | { kind: "conflict"; graphVersion: string; canvas?: true }
  | ({
      kind: "replayed";
      direction: "undo" | "redo";
      operationId: number;
      graphVersion: string;
      workspace: ProjectWorkspace;
    } & (
      | { command: ProjectGraphCommand; canvas?: undefined }
      | {
          command: CanvasGraphEditCommand;
          canvas: {
            packageFingerprint: string;
            contentChanged: boolean;
            inverse: CanvasGraphEditInverse;
            affected: PlanGraphAffectedRefs;
          };
        }
    ));

export type ProjectGraphHistorySettlementMode =
  | { mode: "legacy-only" }
  | { mode: "acknowledge"; direction: "undo" | "redo" };

export type ProjectGraphHistoryEntry = Omit<PlanGraphOperationLogEntry, "affected" | "createdAt">;

export type PlanGraphOperationLogAppend = Omit<
  PlanGraphOperationLogEntry,
  "id" | "createdAt" | "undoneAt"
>;

export type ProjectGraphEdit = Omit<PlanGraphOperationLogAppend, "command"> &
  (
    | { command: ProjectGraphCommand; sourceBefore: ProjectGraphSource }
    | {
        command: CanvasGraphEditCommand;
        sourceBefore: "canvas_package";
        workspaceRef: ProjectWorkspace;
      }
  );

export type ProjectGraphEditRecovery =
  | { command: ProjectGraphCommand }
  | {
      command: CanvasGraphEditCommand;
      canvasWorkspace: ProjectWorkspace;
      retrySourceTaskTitle?: string;
    }
  | { history: true }
  | { observeCanvas: true };

export type RecordedCanvasGraphEdit = {
  kind: "recorded";
  graphVersion: string;
  operationId: number;
  canvas: {
    workspace: ProjectWorkspace;
    command: CanvasGraphEditCommand;
    inverse: CanvasGraphEditInverse;
    packageFingerprint: string;
    affected: PlanGraphAffectedRefs;
  };
};

export type ProjectGraphEditSettlement =
  | { kind: "conflict"; graphVersion: string; canvas?: true }
  | { kind: "observed"; graphVersion: string }
  | { kind: "recorded"; graphVersion: string; operationId: number; canvas?: never }
  | RecordedCanvasGraphEdit;

export type PlanGraphOperationLog = {
  append(entry: PlanGraphOperationLogAppend): Promise<number>;
  latestUndoable(excludedIds?: readonly number[]): Promise<PlanGraphOperationLogEntry | null>;
  latestRedoable(excludedIds?: readonly number[]): Promise<PlanGraphOperationLogEntry | null>;
  markUndone(id: number): Promise<void>;
  markRedone(id: number): Promise<void>;
  clear(): Promise<void>;
  projectEntries(direction: "undo" | "redo"): AsyncIterable<ProjectGraphHistoryEntry>;
  stageProjectGraphCleanup(cleanup: ProjectGraphHistoryCleanup): Promise<boolean>;
  settleProjectGraphCleanup(
    mode?: ProjectGraphHistorySettlementMode
  ): Promise<ProjectGraphHistorySettlement | undefined>;
  stageProjectGraphEdit(edit: ProjectGraphEdit): Promise<boolean>;
  settleProjectGraphEdit(
    recovery?: ProjectGraphEditRecovery
  ): Promise<ProjectGraphEditSettlement | undefined>;
};

export type PlanGraphIndexStoreFactory = (options: {
  projectRoot: PackageWorkspaceRef;
  indexPath?: string;
}) => Promise<PlanGraphIndexStore & { log: PlanGraphOperationLog; indexPath: string }>;

export type PlanGraphLayoutStore = {
  taskLayout?(
    workspace: ProjectWorkspace,
    command: PlanGraphCommand,
    manifest: PlanPackageManifest,
    expectedNode?: RemoveTaskCommand["layoutNode"],
    replay?: { change: LayoutChange; direction: "undo" | "redo" }
  ): Promise<
    | {
        change?: LayoutChange;
        write?: CanvasOperationHistoryWrite["layout"];
        verify?: () => void;
        previousNode?: RemoveTaskCommand["layoutNode"];
      }
    | undefined
  >;
  read(
    projectRoot: PackageWorkspaceRef,
    layoutScope: UpdateLayoutCommand["layoutScope"]
  ): Promise<unknown>;
  write(
    projectRoot: PackageWorkspaceRef,
    layoutScope: UpdateLayoutCommand["layoutScope"],
    layout: unknown
  ): Promise<unknown>;
};

export type PlanGraphCommandDependencies = {
  repository: PlanGraphPackageRepository;
  createIndexStore: PlanGraphIndexStoreFactory;
  layoutStore: PlanGraphLayoutStore;
};
