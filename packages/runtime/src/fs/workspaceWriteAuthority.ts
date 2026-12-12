import { AsyncLocalStorage } from "node:async_hooks";
import type { ProjectRootIdentity } from "./projectRootIdentity.js";
import { statSync } from "node:fs";
import { sameFileIdentity, type ProjectIdentity } from "../projectInstance.js";

type WorkspaceWriteAuthority = {
  expected: ProjectIdentity;
  checkSession: () => boolean;
  confirm: () => Promise<void>;
  target?: { root: string; identity: NonNullable<ProjectRootIdentity> };
};

const authority = new AsyncLocalStorage<WorkspaceWriteAuthority>();

export function workspaceWriteConflict() {
  return Object.assign(
    new Error("Project was moved, removed, or replaced. Reopen the project before saving."),
    { code: "project_write_owner_changed", kind: "conflict" }
  );
}

export function runWithWorkspaceWriteAuthority<T>(owner: WorkspaceWriteAuthority, apply: () => T) {
  return authority.run(owner, apply);
}

export function withWorkspaceWriteTarget<T>(
  root: string,
  identity: ProjectRootIdentity,
  apply: () => T
) {
  const owner = assertWorkspaceWriteAuthority();
  if (!owner) return apply();
  if (!identity) throw workspaceWriteConflict();
  return authority.run({ ...owner, target: { root, identity } }, () => {
    assertWorkspaceWriteAuthority();
    return apply();
  });
}

export function assertWorkspaceWriteAuthority() {
  const owner = authority.getStore();
  if (!owner) return;
  const { expected } = owner;
  const identity = expected.managedDirectoryIdentity ?? expected.workspaceDirectoryIdentity;
  const entry = statSync(expected.workspaceRoot, { throwIfNoEntry: false });
  if (
    !owner.checkSession() ||
    !entry?.isDirectory() ||
    (identity && !sameFileIdentity(entry, identity))
  )
    throw workspaceWriteConflict();
  if (owner.target) {
    const target = statSync(owner.target.root, { throwIfNoEntry: false });
    if (!target?.isDirectory() || !sameFileIdentity(target, owner.target.identity))
      throw workspaceWriteConflict();
  }
  return owner;
}

export async function confirmWorkspaceWriteAuthority() {
  const owner = assertWorkspaceWriteAuthority();
  if (owner) {
    await owner.confirm();
    assertWorkspaceWriteAuthority();
  }
}
