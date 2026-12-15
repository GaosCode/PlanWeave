import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, renameSync } from "node:fs";
import { publishWorkspaceChanges, publishWorkspaceFiles } from "../fs/workspacePublication.js";
import { runWithWorkspaceWriteAuthority } from "../fs/workspaceWriteAuthority.js";
import { withImportAdmissions } from "../package/importTransactionAdmission.js";
import * as locks from "../package/importTransactionLock.js";
import * as transactions from "../package/importTransaction.js";
import { listPendingImportTransactions } from "../package/importRecovery.js";
import { defaultLockFs } from "../fs/advisoryLockOwner.js";
import { withDesktopWorkspaceWrite } from "../desktop/workspaceWrite.js";
import { projectInstanceIdentity } from "../projectInstance.js";
import { listProjects } from "../desktop/projectApi.js";
import { renameTaskCanvas } from "../desktop/canvasApi.js";
import { loadProjectGraph } from "../projectGraph/loadProjectGraph.js";
import * as fs from "node:fs/promises";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import * as json from "../json.js";
import { createEmptyState, readState, writeState } from "../state.js";
import { createTestWorkspace } from "./promptTestHelpers.js";
import { temporaryLockHome } from "./support/temporaryLockHome.mjs";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>())
}));

beforeAll(temporaryLockHome);
afterEach(() => vi.restoreAllMocks());

it("scans empty recovery roots without creating holders or reader receipts", async () => {
  const { init } = await createTestWorkspace();
  const root = init.workspace.workspaceRoot;
  const recovery = join(root, "desktop", "recovery", "package-import");
  const holder = vi.spyOn(defaultLockFs, "writeFile");
  const receipt = vi.spyOn(json, "writeJsonFile");
  expect(await listPendingImportTransactions(root)).toEqual([]);
  await fs.mkdir(recovery, { recursive: true });
  expect(await listPendingImportTransactions(root)).toEqual([]);
  expect(holder).not.toHaveBeenCalled();
  expect(receipt).not.toHaveBeenCalled();
  const transaction = await transactions.ImportTransaction.create({
    workspaceRoot: root,
    transactionId: "pending"
  });
  try {
    holder.mockClear();
    receipt.mockClear();
    expect(await listPendingImportTransactions(root)).toMatchObject([{ transactionId: "pending" }]);
    expect(holder).toHaveBeenCalled();
    expect(receipt).toHaveBeenCalled();
  } finally {
    await transaction.rollback();
  }
});

it("rechecks the admission gate when a publisher starts during an empty scan", async () => {
  const { init } = await createTestWorkspace();
  const root = init.workspace.workspaceRoot;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const locked = vi.spyOn(locks, "withImportTransactionReadAdmission");
  let writer: Promise<void> | undefined;
  vi.spyOn(transactions, "hasImportTransactionJournals").mockImplementationOnce(async () => {
    writer = locks.withImportTransactionMutationAdmission([root], [], async () => {
      entered.resolve();
      await release.promise;
    });
    await Promise.race([writer, entered.promise]);
    return false;
  });
  const scan = listPendingImportTransactions(root);
  try {
    await Promise.race([entered.promise, scan]);
    await vi.waitFor(() => expect(locked).toHaveBeenCalled());
  } finally {
    release.resolve();
    await writer;
    await expect(scan).resolves.toEqual([]);
  }
});

it("leaves no reader directories across distinct paths, including rejected actions", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pw-admissions-"));
  const requests = Array.from({ length: 12 }, (_, i) => ({
    path: join(root, String(i)),
    mode: "shared" as const
  }));
  const failure = new Error("action failed");
  await withImportAdmissions(requests, async () => {});
  expect(await fs.readdir(root)).toEqual([]);
  await expect(
    withImportAdmissions(requests, async () => {
      throw failure;
    })
  ).rejects.toBe(failure);
  expect(await fs.readdir(root)).toEqual([]);
});

it("retains an overlapping reader and removes the directory only on last release", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pw-admissions-"));
  const path = join(root, "shared");
  const readers = `${path}.readers`;
  const requests = [{ path, mode: "shared" as const }];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = withImportAdmissions(requests, async () => {
    entered.resolve();
    await release.promise;
  });
  try {
    await Promise.race([entered.promise, first]);
    const original = await fs.readdir(readers);
    await withImportAdmissions(requests, async () => {
      expect(await fs.readdir(readers)).toHaveLength(2);
    });
    expect(await fs.readdir(readers)).toEqual(original);
  } finally {
    release.resolve();
    await first;
  }
  expect(await fs.readdir(root)).toEqual([]);
});

it("publishes the next reader even when the last release removes its empty directory", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pw-admissions-"));
  const path = join(root, "shared");
  const readers = `${path}.readers`;
  const write = fs.writeFile;
  let raced = false;
  vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
    if (!raced && dirname(String(file)) === readers) {
      raced = true;
      await fs.rmdir(readers);
    }
    return write(file, data, options);
  });
  await withImportAdmissions([{ path, mode: "shared" }], async () => {
    expect(raced).toBe(true);
    expect(await fs.readdir(readers)).toHaveLength(1);
  });
  expect(await fs.readdir(root)).toEqual([]);
});

it.each([
  ["mkdir", "ENOENT"],
  ["open", "EINVAL"]
])("retries %s %s only after the reader directory disappears", async (syscall, code) => {
  const root = await fs.mkdtemp(join(tmpdir(), "pw-admissions-"));
  const path = join(root, "shared");
  const readers = `${path}.readers`;
  const write = vi.spyOn(json, "writeJsonFile").mockImplementationOnce(async () => {
    await fs.rmdir(readers);
    throw Object.assign(new Error("reader directory removed"), { syscall, code });
  });
  await withImportAdmissions([{ path, mode: "shared" }], async () => {
    expect(await fs.readdir(readers)).toHaveLength(1);
  });
  expect(write).toHaveBeenCalledTimes(2);
  expect(await fs.readdir(root)).toEqual([]);
});

it("cleans up a failed registration without retrying unrelated open errors", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pw-admissions-"));
  const path = join(root, "shared");
  const failure = Object.assign(new Error("unrelated open"), { code: "ENOENT", syscall: "open" });
  const write = vi.spyOn(json, "writeJsonFile").mockRejectedValueOnce(failure);
  const action = vi.fn(async () => {});
  await expect(withImportAdmissions([{ path, mode: "shared" }], action)).rejects.toBe(failure);
  expect(action).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(1);
  expect(await fs.readdir(root)).toEqual([]);
});

it("removes stale reader directories on exclusive entry but leaves unrelated files intact", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pw-admissions-"));
  const path = join(root, "shared");
  const readers = `${path}.readers`;
  await fs.mkdir(readers);
  await fs.writeFile(join(readers, "stale.json"), JSON.stringify({ pid: 2147483647 }));
  await withImportAdmissions([{ path, mode: "exclusive" }], async () => {
    await expect(fs.access(readers)).rejects.toMatchObject({ code: "ENOENT" });
  });
  await fs.mkdir(readers);
  await fs.writeFile(join(readers, "keep"), "other");
  await withImportAdmissions([{ path, mode: "shared" }], async () => {});
  await withImportAdmissions([{ path, mode: "exclusive" }], async () => {});
  expect(await fs.readdir(readers)).toEqual(["keep"]);
});

it.each([
  false,
  true
])("releases a failed reader receipt before the next import (writeFails=%s)", async (writeFails) => {
  const fixture = await createTestWorkspace();
  const workspace = fixture.init.workspace;
  const before = await fs.readFile(workspace.stateFile, "utf8");
  const releaseError = Object.assign(new Error("reader release EIO"), { code: "EIO" });
  const writeError = new Error("state publication failed");
  const actualRm = fs.rm;
  const actualWrite = json.writeJsonFile;
  let receipt = "";
  let failed = false;
  vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
    if (!failed && String(path).includes(".readers/") && String(path).endsWith(".json")) {
      failed = true;
      receipt = String(path);
      throw releaseError;
    }
    return actualRm(path, options);
  });
  if (writeFails) {
    vi.spyOn(json, "writeJsonFile").mockImplementation(async (path, value) => {
      if (path === workspace.stateFile) throw writeError;
      return actualWrite(path, value);
    });
  }
  try {
    const write = writeState(workspace.stateFile, createEmptyState());
    if (writeFails) {
      await expect(write).rejects.toMatchObject({ errors: [writeError, releaseError] });
      expect(await fs.readFile(workspace.stateFile, "utf8")).toBe(before);
    } else {
      await expect(write).rejects.toBe(releaseError);
      expect(await readState(workspace.stateFile)).toEqual(createEmptyState());
    }
    expect(receipt).not.toBe("");
    await expect(fs.access(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    vi.restoreAllMocks();
    const transaction = await transactions.ImportTransaction.create({
      workspaceRoot: workspace.workspaceRoot
    });
    await transaction.commit();
  } finally {
    vi.restoreAllMocks();
    if (receipt) await actualRm(receipt, { force: true });
  }
});

it("preserves diagnostics and the receipt when both cleanup attempts fail", async () => {
  const fixture = await createTestWorkspace();
  const errors = [
    new Error("first receipt release failed"),
    new Error("second receipt release failed")
  ];
  const actualRm = fs.rm;
  let receipt = "";
  let attempts = 0;
  vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
    if (!receipt && String(path).includes(".readers/") && String(path).endsWith(".json")) {
      receipt = String(path);
    }
    if (String(path) === receipt) throw errors[attempts++];
    return actualRm(path, options);
  });
  try {
    await expect(
      writeState(fixture.init.workspace.stateFile, createEmptyState())
    ).rejects.toMatchObject({
      errors
    });
    expect(attempts).toBe(2);
    expect(receipt.startsWith(join(tmpdir(), "pw-lock-home-"))).toBe(true);
    expect(JSON.parse(await fs.readFile(receipt, "utf8"))).toEqual({ pid: process.pid });
  } finally {
    vi.restoreAllMocks();
    if (receipt) await actualRm(receipt, { force: true });
  }
});

async function publicationOwner(home: string) {
  const expected = {
    kind: "managed" as const,
    workspaceRoot: home,
    projectId: "managed-test",
    rootPath: home,
    createdAt: new Date(0).toISOString(),
    managedDirectoryIdentity: await fs.stat(home)
  };
  return { expected, confirm: async () => {}, checkSession: () => true };
}
it("publishes a reader immediately, drains it before exclusive access and never republishes its receipt", async () => {
  const { home } = await createTestWorkspace();
  const path = join(home, "admission");
  const readers = `${path}.readers`;
  const inside = Promise.withResolvers<string[]>();
  const release = Promise.withResolvers<void>();
  const read = runWithWorkspaceWriteAuthority(await publicationOwner(home), () =>
    publishWorkspaceFiles(() =>
      withImportAdmissions([{ path, mode: "shared" }], async () => {
        inside.resolve(await fs.readdir(readers));
        await release.promise;
      })
    )
  );
  let entered = false;
  let writer: Promise<void> | undefined;
  try {
    const files = await Promise.race([
      inside.promise,
      read.then(() => {
        throw new Error("Reader exited before registration");
      })
    ]);
    expect(files).toHaveLength(1);
    const receipt = join(readers, files[0]);
    expect(await json.readJsonFile(receipt)).toEqual({ pid: process.pid });
    const spy = vi.spyOn(json, "readJsonFile");
    writer = withImportAdmissions([{ path, mode: "exclusive" }], async () => {
      entered = true;
    });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledWith(receipt));
    expect(entered).toBe(false);
  } finally {
    release.resolve();
    await read;
    await writer;
  }
  expect(entered).toBe(true);
  await expect(fs.access(readers)).rejects.toMatchObject({ code: "ENOENT" });
  await withImportAdmissions([{ path, mode: "exclusive" }], async () =>
    expect(fs.access(readers)).rejects.toMatchObject({ code: "ENOENT" })
  );
});

it("releases all readers after consecutive desktop canvas renames in the same process", async () => {
  const { root, init } = await createTestWorkspace();
  const project = (await listProjects()).find((item) => item.projectId === init.workspace.id);
  if (!project) throw new Error("Missing project");
  const tracked = new Set<string>();
  const actual = json.writeJsonFile;
  vi.spyOn(json, "writeJsonFile").mockImplementation(async (path, value, options) => {
    if (dirname(path).endsWith(".readers")) tracked.add(path);
    return actual(path, value, options);
  });
  for (const title of ["First title", "Second title"]) {
    await withDesktopWorkspaceWrite(
      {
        projectRoot: project.rootPath,
        expectedIdentity: projectInstanceIdentity(project),
        checkSession: () => true
      },
      () => renameTaskCanvas(project.rootPath, "default", title)
    );
    expect(tracked.size).toBeGreaterThan(0);
    for (const receipt of tracked)
      await expect(fs.access(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    tracked.clear();
    await locks.withImportTransactionMutationAdmission(
      [init.workspace.workspaceRoot],
      [init.workspace.packageDir],
      async () => {
        const manifest = await json.readJsonFile<{ project: { title: string } }>(
          init.workspace.manifestFile
        );
        expect(manifest.project.title).toBe(title);
      }
    );
    expect((await loadProjectGraph(root)).manifest.canvases[0].title).toBe(title);
  }
});

it.each([
  true,
  false
])("stages only explicit business files and leaves coordination writes immediately readable (authorize=%s)", async (accepted) => {
  const { home } = await createTestWorkspace();
  const manifest = join(home, "manifest.json");
  const prompt = join(home, "prompt.md");
  const state = join(home, "session.json");
  await json.writeJsonFile(manifest, { title: "before" });
  await fs.writeFile(prompt, "before");
  await runWithWorkspaceWriteAuthority(await publicationOwner(home), () =>
    publishWorkspaceFiles(
      async (writers) => {
        await writers.writeJson(manifest, { title: "after" });
        await writers.writeText(prompt, "after");
        for (const sequence of [1, 2]) {
          await json.writeJsonFile(state, { sequence });
          expect(await json.readJsonFile(state)).toEqual({ sequence });
        }
        await fs.rm(state);
      },
      async () => {
        expect(await json.readJsonFile(manifest)).toEqual({ title: "before" });
        expect(await fs.readFile(prompt, "utf8")).toBe("before");
        return accepted;
      }
    )
  );
  expect(await json.readJsonFile(manifest)).toEqual({ title: accepted ? "after" : "before" });
  expect(await fs.readFile(prompt, "utf8")).toBe(accepted ? "after" : "before");
  await expect(fs.access(state)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains recovery files without compensating into a replacement during publication", async () => {
  const { home } = await createTestWorkspace();
  const root = join(home, "original");
  const replacement = join(home, "replacement");
  const moved = join(home, "moved");
  const prompt = join(root, "prompt.md");
  await fs.mkdir(root);
  await fs.mkdir(replacement);
  await fs.writeFile(prompt, "original");
  await fs.writeFile(join(replacement, "prompt.md"), "replacement");
  const owner = await publicationOwner(root);
  let swapped = false;
  owner.checkSession = () => {
    if (!swapped && !existsSync(prompt)) {
      renameSync(root, moved);
      renameSync(replacement, root);
      swapped = true;
    }
    return true;
  };
  const publication = runWithWorkspaceWriteAuthority(owner, () =>
    publishWorkspaceChanges(root, async (changes) => {
      changes.removeFile(prompt);
      await changes.writeJson(join(root, "manifest.json"), { nodes: [] });
    })
  );
  const [outcome] = await Promise.allSettled([publication]);
  expect(swapped).toBe(true);
  expect(outcome).toMatchObject({
    status: "rejected",
    reason: { errors: [{ kind: "conflict" }, { kind: "conflict" }] }
  });
  expect(await fs.readdir(root)).toEqual(["prompt.md"]);
  expect(await fs.readFile(prompt, "utf8")).toBe("replacement");
  const staging = (await fs.readdir(home)).filter((path) =>
    path.startsWith(".planweave-publication-")
  );
  expect(staging).toHaveLength(1);
  const retained = join(home, staging[0]!);
  await expect(publication).rejects.toThrow(retained);
  const files = await fs.readdir(retained);
  expect(
    await Promise.all(files.map((path) => fs.readFile(join(retained, path), "utf8")))
  ).toContain("original");
});
