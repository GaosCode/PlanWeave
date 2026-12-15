import { mkdirSync, renameSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  withProjectMutationLock,
  listProjects,
  planweaveHomeIsolation
} from "@planweave-ai/runtime";
import { backgroundFileOperation, bindBackgroundFileAccess } from "../../main/backgroundFileAccess";
import {
  desktopDiagnosticsLogPath,
  ensureDesktopDiagnosticsLog,
  recordDesktopError
} from "../../main/desktopDiagnosticsLog";
import { getTerminalPreferences, updateTerminalPreferences } from "../../main/terminalApps";
import { runtimeBridgeDesktopShellHandlers } from "../../main/runtimeBridgeDesktopShellHandlers";

export function registerBackgroundHomeIOTests() {
  let home: string;
  let profile: string;
  let outside: string;
  let sentinel: string;
  let current: string;
  let preferences: string;
  let legacy: string;
  const bytes = '{"defaultTerminalAppId":"iterm2"}\r\n';
  const patch = { defaultTerminalAppId: "terminal" } as const;

  beforeAll(async () => {
    const isolation = planweaveHomeIsolation();
    if (!isolation) throw new Error("Missing session");
    home = isolation.home.root;
    profile = isolation.profile.root;
    outside = await realpath(await mkdtemp(join(tmpdir(), "pw-background-control-")));
    sentinel = join(outside, "prefs.json");
    await writeFile(sentinel, bytes);
    legacy = join(profile, "terminal-preferences.json");
    bindBackgroundFileAccess(isolation);
  });

  beforeEach(async () => {
    current = await mkdtemp(join(home, "case-"));
    vi.stubEnv("PLANWEAVE_HOME", current);
    vi.stubEnv("PLANWEAVE_DESKTOP_BACKGROUND_TEST", "1");
    vi.stubEnv("HOME", outside);
    preferences = join(current, "config", "terminal-preferences.json");
    await mkdir(dirname(preferences));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    expect(await readFile(sentinel, "utf8")).toBe(bytes);
    expect(await readdir(outside)).toEqual(["prefs.json"]);
    expect((await readdir(home)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("skips local CLI discovery and rejects foreign registry paths", async () => {
    const tools = await import("../../main/agentTools");
    vi.spyOn(tools, "detectAgentTools").mockRejectedValue(new Error("Unexpected agent probe"));
    const agents = await runtimeBridgeDesktopShellHandlers.detectAgentTools();
    expect(agents.some((agent) => agent.kind === "codex")).toBe(true);
    expect(
      agents.every((agent) => !agent.installed && agent.unavailableReason?.includes("disabled"))
    ).toBe(true);
    expect(tools.detectAgentTools).not.toHaveBeenCalled();
    await expect(listProjects(outside)).rejects.toThrow(/isolation/);
    await expect(listProjects("")).rejects.toThrow(/isolation/);
  });

  it("keeps project locks inside the profile and rejects a replaced lock directory", async () => {
    const locks = join(profile, "planweave-locks", "project-locks");
    await withProjectMutationLock(current, async () => {
      expect(await readdir(locks)).toHaveLength(1);
    });
    expect(await readdir(locks)).toEqual([]);
    await rename(locks, `${locks}-saved`);
    await symlink(outside, locks, "junction");
    try {
      await expect(withProjectMutationLock(current, async () => undefined)).rejects.toThrow(
        /isolation/
      );
    } finally {
      await rename(locks, `${locks}-link`);
      await rename(`${locks}-saved`, locks);
    }
  });

  for (const kind of ["symlink", "hardlink"] as const) {
    const attach = async (path: string) =>
      kind === "hardlink" ? link(sentinel, path) : symlink(sentinel, path, "file");
    it(`rejects ${kind} preferences in both stores before reading, migrating or saving`, async () => {
      for (const path of [legacy, preferences]) {
        await attach(path);
        await expect(getTerminalPreferences()).rejects.toThrow(/isolation/);
        await expect(updateTerminalPreferences(patch)).rejects.toThrow(/isolation/);
        await rename(path, join(current, kind + (path === legacy ? "-old" : "-new")));
        expect(await readdir(dirname(preferences))).toEqual([]);
      }
    });
    it(`refuses ${kind} diagnostics targets and preserves the log if rotation is unsafe`, async () => {
      const path = desktopDiagnosticsLogPath();
      await mkdir(dirname(path), { recursive: true });
      await attach(path);
      await expect(ensureDesktopDiagnosticsLog()).rejects.toThrow(/isolation/);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await recordDesktopError("append", "failure");
      await rename(path, `${path}.previous`);
      const full = "x".repeat(2 * 1024 * 1024);
      await writeFile(path, full);
      await recordDesktopError("rotate", "failure");
      expect(error).toHaveBeenCalledTimes(2);
      expect(await readFile(path, "utf8")).toEqual(full);
    });
  }

  it("migrates once, ignores the predictable temp name and keeps concurrent writes in order", async () => {
    expect(await getTerminalPreferences()).toEqual({ defaultTerminalAppId: null });
    await writeFile(legacy, bytes);
    await symlink(sentinel, `${preferences}.tmp`, "file");
    try {
      expect(await getTerminalPreferences()).toEqual(JSON.parse(bytes));
      expect(JSON.parse(await readFile(preferences, "utf8"))).toEqual(JSON.parse(bytes));
      await writeFile(legacy, "bad json");
      await Promise.all([
        updateTerminalPreferences({ defaultTerminalAppId: "ghostty" }),
        updateTerminalPreferences(patch)
      ]);
      expect(await getTerminalPreferences()).toEqual(patch);
      expect(JSON.parse(await readFile(preferences, "utf8"))).toEqual(patch);
      expect(await realpath(`${preferences}.tmp`)).toBe(sentinel);
      await writeFile(preferences, "bad json");
      await expect(updateTerminalPreferences(patch)).rejects.toThrow(SyntaxError);
      expect(await readFile(preferences, "utf8")).toBe("bad json");
    } finally {
      await rename(legacy, join(current, "original"));
    }
  });

  it("binds queued entries to the selected Home and rechecks directory identity", async () => {
    const path = await ensureDesktopDiagnosticsLog();
    const queued = recordDesktopError("initial", "pw_operator_SECRET");
    process.env.PLANWEAVE_HOME = home;
    await queued;
    expect(await readFile(path, "utf8")).not.toContain("SECRET");
    expect(JSON.parse(await readFile(path, "utf8")).operation).toBe("initial");
    await expect(readFile(desktopDiagnosticsLogPath())).rejects.toMatchObject({ code: "ENOENT" });
    process.env.PLANWEAVE_HOME = current;
    const failure = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pending = recordDesktopError("discard", "failure");
    renameSync(dirname(path), `${dirname(path)}-saved`);
    mkdirSync(dirname(path));
    await pending;
    expect(failure).toHaveBeenCalledOnce();
    expect(await readdir(dirname(path))).toEqual([]);
    const full = "a".repeat(2 * 1024 * 1024);
    await writeFile(path, full);
    await Promise.all([recordDesktopError("rotated", "ok"), recordDesktopError("appended", "ok")]);
    expect(await readFile(`${path}.previous`, "utf8")).toBe(full);
    expect(
      (await readFile(path, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).operation)
    ).toEqual(["rotated", "appended"]);
  });

  it("checks nested cache and profile paths and permits private publication within one root", async () => {
    const read = backgroundFileOperation(readFile, "readFile", true);
    const write = backgroundFileOperation(writeFile, "writeFile", true);
    const publish = backgroundFileOperation(link, "link", true);
    const cache = join(current, "cache");
    await symlink(outside, cache, "junction");
    await expect(read(`${home}/../other`)).rejects.toThrow(/isolation/);
    await expect(read(join(cache, "prefs.json"))).rejects.toThrow(/isolation/);
    await expect(write(join(cache, "new"), "data")).rejects.toThrow(/isolation/);
    await expect(publish(sentinel, preferences)).rejects.toThrow(/isolation/);
    await expect(publish(sentinel, legacy)).rejects.toThrow(/isolation/);
    const temp = join(current, "stage");
    await write(temp, "safe");
    await publish(temp, preferences);
    expect(await read(preferences, "utf8")).toBe("safe");
    const db = join(current, "db");
    await link(sentinel, `${db}-wal`);
    const isolation = planweaveHomeIsolation();
    if (!isolation) throw new Error("Missing session");
    expect(() => isolation.home.sqlite(db)).toThrow(/isolation/);
  });
}
