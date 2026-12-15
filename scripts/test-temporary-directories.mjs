import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pending = new Set();

function cleanupOnExit() {
  for (const cleanup of pending) {
    try {
      cleanup();
    } catch (error) {
      console.error(error);
      process.exitCode ||= 1;
    }
  }
}

export function createTestDirectories(parent = tmpdir()) {
  const owned = new Set();

  function create(prefix) {
    if (!/^[a-z0-9-]+-$/.test(prefix)) throw new Error("Invalid temporary directory prefix.");
    const path = mkdtempSync(join(realpathSync(parent), prefix));
    const { dev, ino } = lstatSync(path, { bigint: true });
    const directory = Object.freeze({ path, dev: String(dev), ino: String(ino) });
    owned.add(directory);
    if (pending.size === 0) process.once("exit", cleanupOnExit);
    pending.add(cleanup);
    return directory;
  }

  function detach() {
    pending.delete(cleanup);
    if (pending.size === 0) process.off("exit", cleanupOnExit);
  }

  function cleanup() {
    const errors = [];
    for (const directory of owned) {
      const { path, dev, ino } = directory;
      try {
        const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (entry) {
          if (
            !entry.isDirectory() ||
            String(entry.dev) !== dev ||
            String(entry.ino) !== ino ||
            realpathSync(path) !== path
          ) {
            throw new Error(`Refusing to remove a replaced test directory: ${path}`);
          }
          rmSync(path, { recursive: true, maxRetries: 3 });
        }
      } catch (error) {
        errors.push(error);
      }
    }
    owned.clear();
    detach();
    if (errors.length) throw new AggregateError(errors, "Test directory cleanup failed.");
  }

  return { create, cleanup, detach };
}

export function createTemporaryTestEnvironment(prefix) {
  const parent = realpathSync(tmpdir());
  const macSystemTemp =
    process.platform === "darwin" && /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(parent);
  const directories = createTestDirectories(macSystemTemp ? "/tmp" : parent);
  const { path } = directories.create(prefix);
  return { path, env: { TMPDIR: path, TMP: path, TEMP: path }, cleanup: directories.cleanup };
}

export async function withTemporaryQaDirectory(run) {
  const directory = createTemporaryTestEnvironment("pw-qa-");
  try {
    return await run(directory.path, { ...process.env, ...directory.env });
  } finally {
    directory.cleanup();
  }
}
