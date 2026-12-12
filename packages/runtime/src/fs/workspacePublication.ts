import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { renameSync, unlinkSync, copyFileSync, lstatSync, constants, accessSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  assertWorkspaceWriteAuthority,
  confirmWorkspaceWriteAuthority
} from "./workspaceWriteAuthority.js";

type WorkspaceFile = { path: string; temporary: string };
const pending = new AsyncLocalStorage<WorkspaceFile[]>();

export async function publishWorkspaceFiles<T>(
  prepare: () => Promise<T>,
  authorize?: () => Promise<boolean>
): Promise<T> {
  const owner = assertWorkspaceWriteAuthority();
  if (!owner) return prepare();
  const files: WorkspaceFile[] = [];
  let committed = false;
  const published: { path: string; previous?: string }[] = [];
  try {
    const value = await pending.run(files, prepare);
    await confirmWorkspaceWriteAuthority();
    if (authorize && !(await authorize())) return value;
    for (const { temporary, path } of files) {
      assertWorkspaceWriteAuthority();
      const previous = lstatSync(path, { throwIfNoEntry: false })
        ? temporary + ".previous"
        : undefined;
      if (previous) copyFileSync(path, previous, constants.COPYFILE_EXCL);
      published.push({ path, previous });
      renameSync(temporary, path);
    }
    committed = true;
    return value;
  } catch (error) {
    for (const { path, previous } of published.reverse()) {
      assertWorkspaceWriteAuthority();
      if (previous) renameSync(previous, path);
      else if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
    }
    throw error;
  } finally {
    if (committed)
      await Promise.all(
        published.map(({ previous }) => (previous ? rm(previous, { force: true }) : undefined))
      );
    await Promise.all(files.map(({ temporary }) => rm(temporary, { force: true })));
  }
}

export async function stageWorkspaceText(path: string, text: string): Promise<boolean> {
  const files = pending.getStore();
  if (!files) return false;
  const owner = assertWorkspaceWriteAuthority();
  if (!owner) throw new Error("Workspace publication requires a project.");
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw new Error("Expected a regular workspace file.");
  if (previous) accessSync(path, constants.W_OK);
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(
    dirname(owner.expected.workspaceRoot),
    `.${basename(path)}.${randomUUID()}.tmp`
  );
  assertWorkspaceWriteAuthority();
  await writeFile(temporary, text, {
    encoding: "utf8",
    flag: "wx",
    mode: previous ? previous.mode & 0o777 : 0o600
  });
  files.push({ temporary, path });
  assertWorkspaceWriteAuthority();
  return true;
}
