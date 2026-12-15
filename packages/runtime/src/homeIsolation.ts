import { AsyncLocalStorage } from "node:async_hooks";
import { userInfo } from "node:os";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  linkSync,
  readdirSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { sameFileIdentity } from "./projectInstance.js";

function denied(): never {
  throw new Error("PlanWeave Home isolation rejected an unsafe path or replaced directory.");
}

export class IsolatedDirectory {
  private readonly identity: Stats;
  private readonly pendingLinks = new Map<string, string>();

  constructor(readonly root: string) {
    this.identity = lstatSync(root);
    if (!this.identity.isDirectory() || realpathSync(root) !== root) denied();
    Object.freeze(this);
  }

  contains(path: string): boolean {
    const suffix = relative(this.root, resolve(path));
    return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
  }

  directory(path: string, create = false): string {
    if (!isAbsolute(path) || path.split(/[\\/]/).includes("..")) denied();
    const target = resolve(path);
    const suffix = relative(this.root, target);
    if (!this.contains(target)) denied();
    const current = lstatSync(this.root, { throwIfNoEntry: false });
    if (
      !current?.isDirectory() ||
      !sameFileIdentity(this.identity, current) ||
      realpathSync(this.root) !== this.root
    )
      denied();
    let parent = this.root;
    for (const part of suffix ? suffix.split(sep) : []) {
      parent = join(parent, part);
      let entry = lstatSync(parent, { throwIfNoEntry: false });
      if (!entry && create) {
        mkdirSync(parent, { mode: 0o700 });
        entry = lstatSync(parent);
      }
      if (!entry) break;
      if (!entry.isDirectory()) denied();
    }
    return target;
  }

  checkEntry(path: string, recursive = false): void {
    if (path.split(/[\\/]/).includes("..")) denied();
    const target = resolve(path);
    if (target === this.root) this.directory(target);
    else this.directory(dirname(target));
    const entry = lstatSync(target, { throwIfNoEntry: false });
    const peer = this.pendingLinks.get(target);
    if (peer) {
      if (entry?.isFile() && entry.nlink === 2) {
        this.directory(dirname(peer));
        const other = lstatSync(peer, { throwIfNoEntry: false });
        if (other?.isFile() && sameFileIdentity(entry, other)) return;
        denied();
      }
      this.pendingLinks.delete(peer);
      this.pendingLinks.delete(target);
    }
    if (!entry) return;
    if (entry.isDirectory()) {
      if (recursive)
        for (const name of readdirSync(target)) this.checkEntry(join(target, name), true);
    } else if (!entry.isFile() || entry.nlink !== 1) denied();
  }

  captureDirectory(path: string): () => void {
    let parent = this.directory(path);
    while (!lstatSync(parent, { throwIfNoEntry: false })) {
      if (parent === this.root) denied();
      parent = dirname(parent);
    }
    const identity = lstatSync(parent);
    return () => {
      this.directory(path);
      if (!sameFileIdentity(identity, lstatSync(parent))) denied();
    };
  }

  file(path: string): Stats | undefined {
    if (!this.contains(path)) denied();
    this.directory(dirname(path));
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) denied();
    return entry;
  }

  readText(path: string): string | undefined {
    const expected = this.file(path);
    if (!expected) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      const current = this.file(path);
      if (!current || !sameFileIdentity(opened, expected) || !sameFileIdentity(opened, current))
        denied();
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }

  sqlite(path: string): void {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) this.file(path + suffix);
  }

  linkPrivateFile(temp: string, path: string): void {
    if (!this.file(temp)) denied();
    this.file(path);
    linkSync(temp, path);
    this.pendingLinks.set(temp, path);
    this.pendingLinks.set(path, temp);
  }

  appendText(path: string, content: string, rotateAt?: number): void {
    const parent = this.directory(dirname(path), true);
    const confirm = this.captureDirectory(parent);
    let expected = this.file(path);
    if (expected && rotateAt !== undefined && expected.size >= rotateAt) {
      const previous = `${path}.previous`;
      const prior = this.file(previous);
      confirm();
      if (
        !sameFileIdentity(expected, this.file(path)) ||
        !sameFileIdentity(prior, this.file(previous))
      )
        denied();
      renameSync(path, previous);
      expected = undefined;
    }
    confirm();
    const flags =
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_NOFOLLOW |
      (expected ? 0 : constants.O_CREAT | constants.O_EXCL);
    const fd = openSync(path, flags, 0o600);
    try {
      const opened = fstatSync(fd);
      confirm();
      if (
        (expected && !sameFileIdentity(expected, opened)) ||
        !sameFileIdentity(opened, this.file(path))
      )
        denied();
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
  }

  writeText(path: string, content: string, beforePublish?: () => void): void {
    const original = this.file(path);
    const parent = this.directory(dirname(path), true);
    const identity = lstatSync(parent);
    const temp = join(this.root, `.${randomUUID()}.tmp`);
    const fd = openSync(temp, "wx", 0o600);
    let staged: Stats | undefined;
    let published = false;
    try {
      try {
        staged = fstatSync(fd);
        writeFileSync(fd, content);
      } finally {
        closeSync(fd);
      }
      beforePublish?.();
      if (!sameFileIdentity(original, this.file(path))) denied();
      if (
        !sameFileIdentity(identity, lstatSync(parent)) ||
        !sameFileIdentity(staged, this.file(temp))
      )
        denied();
      renameSync(temp, path);
      published = true;
    } finally {
      if (!published && staged && sameFileIdentity(staged, this.file(temp))) unlinkSync(temp);
    }
  }
}

type HomeIsolation = Readonly<{ home: IsolatedDirectory; profile: IsolatedDirectory }>;
let isolation: HomeIsolation | undefined;
const scopedIsolation = new AsyncLocalStorage<HomeIsolation>();

function createIsolation(home: string, profile: string): HomeIsolation {
  return Object.freeze({
    home: new IsolatedDirectory(home),
    profile: new IsolatedDirectory(profile)
  });
}

export function withIsolatedPlanweaveHome<T>(home: string, profile: string, run: () => T): T {
  if (planweaveHomeIsolation()) throw new Error("PlanWeave Home isolation is already configured.");
  return scopedIsolation.run(createIsolation(home, profile), run);
}

export function planweaveLockDirectory(name: string): string {
  const profile = planweaveHomeIsolation()?.profile;
  if (!profile) return join(userInfo().homedir, ".cache", "planweave", name);
  return profile.directory(join(profile.root, "planweave-locks", name), true);
}

export function isolatePlanweaveHome(home: string, profile: string): void {
  if (planweaveHomeIsolation()) throw new Error("PlanWeave Home isolation is already configured.");
  isolation = createIsolation(home, profile);
}

export function planweaveHomeIsolation() {
  return isolation ?? scopedIsolation.getStore();
}

export function isolatedHomePath(candidate: string | undefined): string | undefined {
  const isolation = planweaveHomeIsolation();
  if (!isolation) return undefined;
  return validatePlanweaveHome(candidate || isolation.home.root);
}

export function validatePlanweaveHome(candidate: string): string {
  const isolation = planweaveHomeIsolation();
  if (!isolation) return candidate;
  const { home } = isolation;
  const path = home.directory(candidate);
  home.directory(join(path, "projects"));
  home.directory(join(path, "desktop"));
  home.file(join(path, "config", "global-prompt.md"));
  return path;
}
