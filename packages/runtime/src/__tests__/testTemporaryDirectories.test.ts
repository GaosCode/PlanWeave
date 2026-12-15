import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createTestDirectories,
  withTemporaryQaDirectory
} from "../../../../scripts/test-temporary-directories.mjs";
import setup from "../../../../scripts/vitest-temporary-directories.mjs";

describe("test directory ownership", () => {
  it("keeps nested workers in their assigned root and removes each scope on completion", async () => {
    const original = process.env.TMPDIR;
    const root = await withTemporaryQaDirectory(async (path: string, env: NodeJS.ProcessEnv) => {
      expect(process.env.TMPDIR).toBe(original);
      expect(env).toMatchObject({ TMPDIR: path, TMP: path, TEMP: path });
      if (process.platform !== "win32") expect(lstatSync(path).mode & 0o077).toBe(0);
      const project = { config: { env: { KEEP: "value" } as NodeJS.ProcessEnv } };
      try {
        for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, path);
        const cleanup = setup(project);
        const worker = project.config.env.TMPDIR!;
        try {
          expect(dirname(worker)).toBe(path);
          expect(project.config.env).toMatchObject({ KEEP: "value", TMP: worker, TEMP: worker });
          writeFileSync(join(worker, "result"), "done");
        } finally {
          cleanup();
        }
        expect(existsSync(worker)).toBe(false);
        expect(existsSync(path)).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
      return path;
    });
    expect(existsSync(root)).toBe(false);
  });

  it("releases the QA root on rejection and the child root on uncaught failure", async () => {
    let root = "";
    await expect(
      withTemporaryQaDirectory(async (path: string, env: NodeJS.ProcessEnv) => {
        root = path;
        const module = new URL(
          "../../../../scripts/test-temporary-directories.mjs",
          import.meta.url
        );
        const child = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `import { createTestDirectories } from ${JSON.stringify(module.href)};
             console.log(createTestDirectories().create("pw-failure-").path);
             throw new Error("child failed");`
          ],
          { encoding: "utf8", env, timeout: 5000 }
        );
        expect(child.status).toBe(1);
        expect(child.stderr).toContain("child failed");
        expect(dirname(child.stdout.trim())).toBe(path);
        expect(existsSync(child.stdout.trim())).toBe(false);
        throw new Error("QA failed");
      })
    ).rejects.toThrow("QA failed");
    expect(existsSync(root)).toBe(false);
  });

  it("refuses a replacement directory while releasing other owned roots", async () => {
    await withTemporaryQaDirectory(async (root: string) => {
      const directories = createTestDirectories(root);
      const first = directories.create("pw-first-");
      const second = directories.create("pw-second-");
      renameSync(first.path, join(root, "moved"));
      mkdirSync(first.path);
      expect(directories.cleanup).toThrow("Test directory cleanup failed");
      expect(existsSync(first.path)).toBe(true);
      expect(existsSync(second.path)).toBe(false);
    });
  });
});
