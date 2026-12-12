import { lstatSync } from "node:fs";
import { join } from "node:path";
import { hasReliableProjectRootIdentity, sameFileIdentity } from "../projectInstance.js";
import type { ProjectRootIdentity } from "./projectRootIdentity.js";
import type { DirectoryLockLease } from "./advisoryLockLease.js";
import { defaultLockFs, inspectLockOwner, removeExactLockOwner } from "./advisoryLockOwner.js";

const drained = new Map<string, NonNullable<ProjectRootIdentity>>();

function physicalLease(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry?.isDirectory() || !hasReliableProjectRootIdentity(entry)) return null;
  return { dev: entry.dev, ino: entry.ino, birthtimeMs: entry.birthtimeMs };
}

export function captureLeaseLocation(lease: DirectoryLockLease) {
  const initial = physicalLease(lease.ownerPath);
  return () => {
    if (!initial || sameFileIdentity(initial, physicalLease(lease.ownerPath))) return true;
    drained.set(lease.name, initial);
    return false;
  };
}

export async function releaseDisplacedLease(lockPath: string) {
  if (!drained.size) return;
  const owner = await inspectLockOwner(lockPath, defaultLockFs);
  if (!owner || owner === "empty" || owner.pid !== process.pid || !owner.holder) return;
  const identity = drained.get(owner.name);
  if (!identity || !sameFileIdentity(identity, physicalLease(join(lockPath, owner.name)))) return;
  await removeExactLockOwner(lockPath, owner.name, defaultLockFs);
  drained.delete(owner.name);
}
