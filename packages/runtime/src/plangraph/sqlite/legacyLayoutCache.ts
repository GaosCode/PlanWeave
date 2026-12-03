import { randomUUID } from "node:crypto";
import { lstat, rename } from "node:fs/promises";
import { withAdvisoryDirectoryLock } from "../../fs/advisoryDirectoryLock.js";
import { isErrno } from "../../fs/advisoryLockOwner.js";
import { isRecord, stringColumn } from "./columns.js";
import { openDatabase, type SqliteDatabase } from "./connection.js";

export function legacyLayoutCachePath(indexPath: string) {
  return `${indexPath}.legacy-layout.sqlite`;
}

function isSqliteCorruption(error: unknown) {
  if (!isRecord(error) || error.code !== "ERR_SQLITE_ERROR" || typeof error.errcode !== "number")
    return false;
  const primaryCode = error.errcode & 0xff;
  return primaryCode === 11 || primaryCode === 26;
}

async function cacheIsCorrupt(path: string) {
  try {
    const db = await openDatabase(path, { readOnly: true });
    try {
      const result = db.prepare("PRAGMA integrity_check(1)").get();
      return result !== undefined && stringColumn(result, "integrity_check") !== "ok";
    } finally {
      db.close();
    }
  } catch (error) {
    if (isSqliteCorruption(error)) return true;
    throw error;
  }
}

async function quarantineCache(path: string) {
  const destination = `${path}.corrupt-${randomUUID()}`;
  const parts: string[] = [];
  for (const suffix of ["-journal", "-wal", "-shm", ""]) {
    try {
      const part = await lstat(path + suffix);
      if (!part.isFile() || part.nlink !== 1)
        throw new Error(
          `Cannot isolate a non-regular or linked SQLite cache file at ${path + suffix}`
        );
      parts.push(suffix);
    } catch (error) {
      if (!suffix || !isErrno(error, "ENOENT")) throw error;
    }
  }
  for (const suffix of parts) await rename(path + suffix, destination + suffix);
}

export async function withLegacyLayoutCache<T>(
  indexPath: string,
  use: (db: SqliteDatabase) => T | Promise<T>
): Promise<T> {
  const path = legacyLayoutCachePath(indexPath);
  const run = async () => {
    const db = await openDatabase(path);
    try {
      db.exec(`PRAGMA busy_timeout=250;
        CREATE TABLE IF NOT EXISTS legacy_field_layout_search (
          proof_key TEXT PRIMARY KEY,
          next_candidate TEXT NOT NULL,
          witness TEXT,
          checkpoint_digest TEXT
        )`);
      if (
        !db
          .prepare(
            "SELECT 1 FROM pragma_table_info('legacy_field_layout_search') WHERE name='checkpoint_digest'"
          )
          .get()
      )
        db.exec("ALTER TABLE legacy_field_layout_search ADD COLUMN checkpoint_digest TEXT");
      return await use(db);
    } finally {
      db.close();
    }
  };
  return withAdvisoryDirectoryLock(
    { lockPath: `${path}.lock`, operation: "legacy-layout-search" },
    async () => {
      try {
        return await run();
      } catch (error) {
        if (!isSqliteCorruption(error)) throw error;
        const file = await lstat(path, { bigint: true });
        if (!file.isFile() || file.nlink !== 1n) throw error;
        if (await cacheIsCorrupt(path)) {
          const current = await lstat(path, { bigint: true });
          if (file.dev === current.dev && file.ino === current.ino) await quarantineCache(path);
        }
      }
      return run();
    }
  );
}
