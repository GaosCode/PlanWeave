import { planweaveHomeIsolation } from "../../homeIsolation.js";
import { assertWorkspaceWriteAuthority } from "../../fs/workspaceWriteAuthority.js";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { isRecord } from "./columns.js";

export type SqliteRunResult = {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
};

export type SqliteStatement = {
  run(...values: unknown[]): SqliteRunResult;
  get(...values: unknown[]): Record<string, unknown> | undefined;
  all(...values: unknown[]): Array<Record<string, unknown>>;
  iterate(...values: unknown[]): Iterable<Record<string, unknown>>;
};

export type SqliteDatabase = {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
};

type SqliteModule = {
  DatabaseSync: new (location: string, options?: { readOnly?: boolean }) => SqliteDatabase;
};

const nodeRequire = createRequire(import.meta.url);

function isSqliteModule(value: unknown): value is SqliteModule {
  return isRecord(value) && typeof value.DatabaseSync === "function";
}

function loadSqliteModule(): SqliteModule {
  const moduleValue: unknown = nodeRequire("node:sqlite");
  if (!isSqliteModule(moduleValue)) {
    throw new Error("node:sqlite module did not expose DatabaseSync.");
  }
  return moduleValue;
}

export async function openDatabase(
  indexPath: string,
  options: { readOnly?: boolean } = {}
): Promise<SqliteDatabase> {
  const home = planweaveHomeIsolation()?.home;
  if (home) home.directory(dirname(indexPath));
  if (!options.readOnly) {
    assertWorkspaceWriteAuthority();
    await mkdir(dirname(indexPath), { recursive: true });
    assertWorkspaceWriteAuthority();
  }
  const sqlite = loadSqliteModule();
  home?.sqlite(indexPath);
  const db = new sqlite.DatabaseSync(indexPath, options);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
