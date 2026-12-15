import { executionReadinessFromStatus } from "../graph/executionReadiness.js";
import { createExecutionGraphSessionFromSnapshot } from "../graph/session.js";
import {
  readPromptGroupKey,
  validateGraphQualityFromGraph
} from "../graph/validateGraphQuality.js";
import { createPackageFileSnapshotFromLoadedPackage } from "../package/fileChanges.js";
import { loadPackage } from "../package/loadPackage.js";
import { toPackagePosixPath } from "../package/packagePosixPath.js";
import { promptReferenceKey } from "../package/promptInventory.js";
import { getExecutionStatus } from "../taskManager/executionStatus.js";
import type {
  ExecutionReadinessDiagnostic,
  GraphQualityDiagnostic,
  PackageFileSnapshot,
  PackageWorkspaceRef
} from "../types.js";
import type { DesktopGraphDiagnosticIssue, DesktopGraphDiagnostics } from "./types/graphTypes.js";

type PromptGroup = { fingerprint: string; key: string };
let lastPromptGroups: ReadonlyMap<string, PromptGroup> = new Map();

async function desktopGraphQuality(snapshot: PackageFileSnapshot) {
  const previous = lastPromptGroups;
  const current = new Map<string, PromptGroup>();
  const report = await validateGraphQualityFromGraph(snapshot.graph, async (prompt) => {
    const path = toPackagePosixPath(promptReferenceKey(prompt));
    const file = Object.hasOwn(snapshot.promptFiles, path) ? snapshot.promptFiles[path] : undefined;
    if (!file) return undefined;
    const cached = current.get(file.path) ?? previous.get(file.path);
    const group =
      cached?.fingerprint === file.hash
        ? cached
        : { fingerprint: file.hash, key: await readPromptGroupKey(file.path) };
    current.set(file.path, group);
    return group.key;
  });
  lastPromptGroups = current;
  return report;
}

function pathFromIds(ids: string[] | undefined): string | undefined {
  return ids && ids.length > 0 ? ids.slice(0, 5).join(", ") : undefined;
}

function graphQualityDiagnostic(diagnostic: GraphQualityDiagnostic): DesktopGraphDiagnosticIssue {
  return {
    code: diagnostic.code,
    message: diagnostic.message,
    path: pathFromIds(diagnostic.affectedIds),
    source: "graph_quality",
    severity: diagnostic.severity,
    ruleType: diagnostic.ruleType,
    affectedIds: diagnostic.affectedIds,
    suggestedTool: diagnostic.suggestedTool,
    fixId: diagnostic.fixId
  };
}

function executionReadinessDiagnostic(
  diagnostic: ExecutionReadinessDiagnostic
): DesktopGraphDiagnosticIssue {
  return {
    code: diagnostic.code,
    message: diagnostic.message,
    path: pathFromIds(diagnostic.affectedRefs),
    source: "execution_readiness",
    severity: diagnostic.severity,
    affectedIds: diagnostic.affectedRefs,
    suggestedTool: diagnostic.suggestedTool
  };
}

export async function getDesktopGraphDiagnostics(
  projectRoot: PackageWorkspaceRef
): Promise<DesktopGraphDiagnostics> {
  const loaded = await loadPackage(projectRoot, { fingerprintManifest: true });
  const snapshot = await createPackageFileSnapshotFromLoadedPackage({
    ...loaded,
    promptFingerprintMode: "stat"
  });
  const session = createExecutionGraphSessionFromSnapshot({
    projectRoot,
    workspace: loaded.workspace,
    snapshot
  });
  const [graphQuality, status] = await Promise.all([
    desktopGraphQuality(snapshot),
    getExecutionStatus({ projectRoot, session })
  ]);
  const executionReadiness = executionReadinessFromStatus(status);
  return {
    graphQuality,
    executionReadiness,
    diagnostics: [
      ...graphQuality.diagnostics.map(graphQualityDiagnostic),
      ...executionReadiness.diagnostics.map(executionReadinessDiagnostic)
    ]
  };
}
