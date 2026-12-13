import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync
} from "node:fs";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { jsonFileText, writeJsonFile, writeTextFileAtomically } from "../json.js";
import { sameFileIdentity } from "../projectInstance.js";
import {
  assertWorkspaceWriteAuthority,
  confirmWorkspaceWriteAuthority,
  workspaceWriteConflict
} from "./workspaceWriteAuthority.js";

type WorkspaceWriters = {
  writeText: (path: string, text: string) => Promise<void>;
  writeJson: (path: string, value: unknown) => Promise<void>;
};

type WorkspaceChanges = WorkspaceWriters & {
  removeFile(path: string): void;
  restoreLink(path: string, target: string): void;
  replaceDirectory(path: string, prepare?: (directory: string) => Promise<void>): Promise<void>;
  moveDirectory(source: string, target: string): void;
};

async function assertDirectoryRemovable(path: string): Promise<void> {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  const pending = [path];
  for (const directory of pending) {
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.length) await access(directory, constants.W_OK | constants.X_OK);
    for (const entry of entries) {
      if (entry.isDirectory()) pending.push(join(directory, entry.name));
    }
  }
}

export async function publishWorkspaceFiles<T>(
  prepare: (writers: WorkspaceWriters) => Promise<T>,
  authorize?: () => Promise<boolean>
): Promise<T> {
  const owner = assertWorkspaceWriteAuthority();
  if (!owner) return prepare({ writeJson: writeJsonFile, writeText: writeTextFileAtomically });
  return publishWorkspaceChanges(owner.expected.workspaceRoot, prepare, authorize);
}

export async function publishWorkspaceChanges<T>(
  root: string,
  prepare: (changes: WorkspaceChanges) => Promise<T>,
  authorize?: () => Promise<boolean>
): Promise<T> {
  assertWorkspaceWriteAuthority();
  const original = statSync(root);
  const staging = await mkdtemp(join(dirname(root), ".planweave-publication-"));
  const stagingIdentity = lstatSync(staging);
  const checkStaging = () => {
    if (!sameFileIdentity(lstatSync(staging, { throwIfNoEntry: false }), stagingIdentity))
      throw new Error(`Workspace staging directory changed at '${staging}'.`);
  };
  const replacedDirectories: string[] = [];
  const steps: (() => void)[] = [];
  const rollback: (() => void)[] = [];
  let retain = false;
  let committed = false;
  const check = () => {
    assertWorkspaceWriteAuthority();
    checkStaging();
    if (!sameFileIdentity(statSync(root, { throwIfNoEntry: false }), original))
      throw workspaceWriteConflict();
  };
  const backup = () => join(staging, randomUUID());
  const ensureParent = (path: string) => {
    const parent = dirname(path);
    if (lstatSync(parent, { throwIfNoEntry: false })) return;
    ensureParent(parent);
    mkdirSync(parent);
    rollback.push(() => rmdirSync(parent));
  };
  const move = (source: string, target: string) => {
    check();
    if (lstatSync(target, { throwIfNoEntry: false }))
      throw new Error(`Workspace destination '${target}' already exists.`);
    ensureParent(target);
    renameSync(source, target);
    rollback.push(() => {
      if (lstatSync(source, { throwIfNoEntry: false }))
        throw new Error(`Cannot restore occupied workspace path '${source}'.`);
      renameSync(target, source);
    });
  };
  const writeText = async (path: string, text: string) => {
    check();
    const previous = lstatSync(path, { throwIfNoEntry: false });
    if (previous && !previous.isFile()) throw new Error("Expected a regular workspace file.");
    if (previous) accessSync(path, constants.W_OK);
    const temporary = join(staging, `.${basename(path)}.${randomUUID()}.tmp`);
    await writeFile(temporary, text, {
      encoding: "utf8",
      flag: "wx",
      mode: previous ? previous.mode & 0o777 : 0o600
    });
    check();
    steps.push(() => {
      const saved = lstatSync(path, { throwIfNoEntry: false }) ? backup() : undefined;
      if (saved) {
        if (!lstatSync(path).isFile()) throw new Error("Expected a regular workspace file.");
        copyFileSync(path, saved, constants.COPYFILE_EXCL);
      }
      check();
      ensureParent(path);
      renameSync(temporary, path);
      rollback.push(() => (saved ? renameSync(saved, path) : unlinkSync(path)));
    });
  };
  try {
    const value = await prepare({
      writeText,
      writeJson: (path, value) => writeText(path, jsonFileText(value)),
      removeFile(path) {
        steps.push(() => {
          const entry = lstatSync(path, { throwIfNoEntry: false });
          if (!entry) return;
          if (entry.isDirectory()) throw new Error(`Cannot remove directory '${path}' as a file.`);
          move(path, backup());
        });
      },
      restoreLink(path, target) {
        steps.push(() => {
          ensureParent(path);
          symlinkSync(target, path);
          rollback.push(() => unlinkSync(path));
        });
      },
      async replaceDirectory(path, initialize) {
        check();
        replacedDirectories.push(path);
        const next = backup();
        await mkdir(next);
        await initialize?.(next);
        steps.push(() => {
          if (lstatSync(path, { throwIfNoEntry: false })) move(path, backup());
          move(next, path);
        });
      },
      moveDirectory(source, target) {
        steps.push(() => move(source, target));
      }
    });
    for (const path of replacedDirectories) {
      check();
      await assertDirectoryRemovable(path);
    }
    check();
    await confirmWorkspaceWriteAuthority();
    if (authorize && !(await authorize())) return value;
    for (const step of steps) {
      check();
      step();
    }
    check();
    committed = true;
    return value;
  } catch (error) {
    const failures: unknown[] = [];
    for (const undo of rollback.reverse()) {
      try {
        check();
        undo();
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) {
      retain = true;
      throw new AggregateError(
        [error, ...failures],
        `Workspace rollback incomplete. Recovery files retained at '${staging}'.`
      );
    }
    throw error;
  } finally {
    if (!retain) {
      try {
        checkStaging();
        await rm(staging, { recursive: true, force: true });
      } catch (error) {
        const outcome = committed ? "committed" : "aborted";
        console.error(
          `Workspace changes ${outcome} at '${root}', but cleanup failed at '${staging}'.`,
          error
        );
      }
    }
  }
}
