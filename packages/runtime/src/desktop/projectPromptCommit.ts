import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  fchmodSync,
  lstatSync,
  renameSync,
  unlinkSync,
  type Stats
} from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ProjectRootIdentity } from "../fs/projectRootIdentity.js";
import { renameWithRetry } from "../json.js";

function matchesEntry(current: Stats | undefined, previous: ProjectRootIdentity | undefined) {
  return (
    current?.dev === previous?.dev &&
    current?.ino === previous?.ino &&
    current?.birthtimeMs === previous?.birthtimeMs
  );
}

export function projectPromptCommit(
  path: string,
  identity: ProjectRootIdentity,
  conflict: Error,
  confirmProject: () => Promise<void>
) {
  const directory = dirname(path);
  const root = dirname(directory);
  const inspect = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  const ownsRoot = () => {
    const current = inspect(root);
    return current?.isDirectory() && matchesEntry(current, identity);
  };
  if (!ownsRoot()) throw conflict;
  let owner = inspect(directory);
  if (owner && !owner.isDirectory()) throw conflict;

  const target = inspect(path);
  if (target && !target.isFile()) throw conflict;

  return async (destination: string, text: string) => {
    if (destination !== path || !ownsRoot() || !matchesEntry(inspect(directory), owner))
      throw conflict;
    await mkdir(directory, { recursive: true });
    const prepared = inspect(directory);
    if (!ownsRoot() || !prepared?.isDirectory() || (owner && !matchesEntry(prepared, owner)))
      throw conflict;
    owner = prepared;
    const ownsDirectory = () => ownsRoot() && matchesEntry(inspect(directory), owner);
    if (!matchesEntry(inspect(path), target)) throw conflict;
    if (target) accessSync(path, constants.W_OK);
    const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    let file: Stats | undefined;
    let committed = false;
    const ownsTemporary = () => file && ownsDirectory() && matchesEntry(inspect(temporary), file);
    try {
      file = await handle.stat();
      if (!ownsTemporary()) throw conflict;
      await writeFile(handle, text, "utf8");
      await renameWithRetry(
        async () => {
          if (!ownsTemporary()) throw conflict;
          await confirmProject();
          if (!ownsTemporary() || !matchesEntry(inspect(path), target)) throw conflict;
          if (target) fchmodSync(handle.fd, target.mode & 0o777);
          renameSync(temporary, path);
          committed = true;
        },
        temporary,
        path
      );
      if (!ownsDirectory() || !matchesEntry(inspect(path), file)) throw conflict;
    } finally {
      try {
        if (!committed) {
          await handle.truncate(0);
          if (ownsTemporary()) unlinkSync(temporary);
        }
      } finally {
        await handle.close();
      }
    }
  };
}
