import type { DesktopProjectSummary } from "./desktop/types/projectTypes.js";
import type { ProjectRootIdentity } from "./fs/projectRootIdentity.js";

export type ProjectIdentity = Pick<
  DesktopProjectSummary,
  | "projectId"
  | "kind"
  | "createdAt"
  | "rootPath"
  | "workspaceRoot"
  | "managedDirectoryIdentity"
  | "workspaceDirectoryIdentity"
>;

export function matchesProjectIdentity(left: ProjectIdentity, right: ProjectIdentity): boolean {
  return (
    left.projectId === right.projectId &&
    left.kind === right.kind &&
    left.createdAt === right.createdAt &&
    left.rootPath === right.rootPath &&
    left.workspaceRoot === right.workspaceRoot
  );
}

export function hasReliableProjectRootIdentity(
  identity: ProjectRootIdentity
): identity is NonNullable<ProjectRootIdentity> {
  return (
    identity !== null &&
    Number.isSafeInteger(identity.dev) &&
    Number.isSafeInteger(identity.ino) &&
    identity.ino > 0 &&
    Number.isFinite(identity.birthtimeMs) &&
    identity.birthtimeMs > 0
  );
}

export function sameFileIdentity(
  current: ProjectRootIdentity | undefined,
  previous: ProjectRootIdentity | undefined
) {
  return (
    current?.dev === previous?.dev &&
    current?.ino === previous?.ino &&
    current?.birthtimeMs === previous?.birthtimeMs
  );
}

export function projectDirectoryFields(
  kind: ProjectIdentity["kind"],
  identity: ProjectRootIdentity
) {
  if (!hasReliableProjectRootIdentity(identity)) return {};
  return kind === "managed"
    ? { managedDirectoryIdentity: identity }
    : { workspaceDirectoryIdentity: identity };
}

function workspaceIdentity(project: ProjectIdentity) {
  return project.kind === "managed"
    ? project.managedDirectoryIdentity
    : project.workspaceDirectoryIdentity;
}

export function projectInstanceIdentity(project: ProjectIdentity) {
  const { projectId, createdAt, kind, rootPath, workspaceRoot } = project;
  const directory = workspaceIdentity(project);
  const identity = directory && {
    dev: directory.dev,
    ino: directory.ino,
    birthtimeMs: directory.birthtimeMs
  };
  return {
    projectId,
    createdAt,
    kind,
    rootPath,
    workspaceRoot,
    ...(identity
      ? kind === "managed"
        ? { managedDirectoryIdentity: identity }
        : { workspaceDirectoryIdentity: identity }
      : {})
  };
}

function managedRegistry(project: ProjectIdentity): string | null {
  if (project.kind !== "managed" || project.workspaceRoot !== project.rootPath) return null;
  const separator = Math.max(
    project.workspaceRoot.lastIndexOf("/"),
    project.workspaceRoot.lastIndexOf("\\")
  );
  return separator > 0 && project.workspaceRoot.slice(separator + 1) === project.projectId
    ? project.workspaceRoot.slice(0, separator)
    : null;
}

export function managedLineage(project: ProjectIdentity): string | null {
  const registry = managedRegistry(project);
  const identity = project.managedDirectoryIdentity;
  return registry && identity && hasReliableProjectRootIdentity(identity)
    ? JSON.stringify([
        registry,
        project.createdAt,
        identity.dev,
        identity.ino,
        identity.birthtimeMs
      ])
    : null;
}

export function indexManagedProjects(projects: DesktopProjectSummary[]) {
  const byLineage = new Map<string, DesktopProjectSummary | null>();
  for (const project of projects) {
    const key = managedLineage(project);
    if (key) byLineage.set(key, byLineage.has(key) ? null : project);
  }
  return byLineage;
}

export function compareProjectInstances(left: ProjectIdentity, right: ProjectIdentity) {
  const a = workspaceIdentity(left);
  const b = workspaceIdentity(right);
  if (!matchesProjectIdentity(left, right)) {
    const lineage = managedLineage(left);
    return lineage && lineage === managedLineage(right) ? "moved" : "replaced";
  }
  if (!a || !b || !hasReliableProjectRootIdentity(a) || !hasReliableProjectRootIdentity(b))
    return "unverified";
  return sameFileIdentity(a, b) ? "same" : "replaced";
}

export function sameProjectInstance(left: ProjectIdentity, right: ProjectIdentity): boolean {
  const result = compareProjectInstances(left, right);
  return (
    result === "same" ||
    (result === "unverified" && !workspaceIdentity(left) && !workspaceIdentity(right))
  );
}

export function findManagedRenameProject(
  catalog: DesktopProjectSummary[],
  original: ProjectIdentity,
  target: ProjectIdentity
): DesktopProjectSummary | null {
  const lineage = managedLineage(original);
  if (!lineage || managedLineage(target) !== lineage) return null;
  return indexManagedProjects(catalog).get(lineage) ?? null;
}
