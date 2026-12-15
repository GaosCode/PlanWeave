import { EventEmitter } from "node:events";
import { renameSync, symlinkSync } from "node:fs";
import { createTestDirectories } from "../../../../scripts/test-temporary-directories.mjs";
import {
  mkdir,
  readdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  initManagedWorkspace,
  planweaveHomeIsolation,
  isolatePlanweaveHome,
  readGlobalPrompt,
  resolvePlanweaveHome,
  updateGlobalPrompt
} from "@planweave-ai/runtime";
import { defaultDesktopSettings, desktopSettingsInvokeChannels } from "../shared/desktopSettings";
import {
  DesktopSettingsStore,
  applyPersistedPlanweaveHomeSetting
} from "../main/desktopSettingsStore";
import { registerBackgroundHomeIOTests } from "./helpers/backgroundHomeIO";
import { guardBackgroundDownloads } from "../main/backgroundDownloads";

const desktopRoot = resolve(import.meta.dirname, "../..");

type FakeParentProcess = EventEmitter & { exitCode?: number };
type FakeChildProcess = EventEmitter & { kill: (signal: string) => boolean };

async function importScript<T>(filename: string): Promise<T> {
  return (await import(pathToFileURL(resolve(desktopRoot, "scripts", filename)).href)) as T;
}

describe("desktop development command", () => {
  it("reserves dev and start for the complete Electron lifecycle", async () => {
    const packageJson = JSON.parse(
      await readFile(resolve(desktopRoot, "package.json"), "utf8")
    ) as { scripts: Record<string, string> };

    expect(packageJson.scripts.dev).toBe("node scripts/dev-desktop.mjs");
    expect(packageJson.scripts.start).toBe("node scripts/start-desktop.mjs");
    expect(packageJson.scripts["dev:renderer"]).toBe("vite --host 127.0.0.1");
  });

  it("creates the executable Node Agent Host environment for start and dev", async () => {
    const { createDesktopDevelopmentLaunchEnvironment } = await importScript<{
      createDesktopDevelopmentLaunchEnvironment: (rendererUrl?: string) => NodeJS.ProcessEnv;
    }>("desktop-launch-environment.mjs");
    const inheritedKey = "PLANWEAVE_DESKTOP_LAUNCH_CONTRACT_TEST";
    const originalInherited = process.env[inheritedKey];
    const originalNode = process.env.PLANWEAVE_DESKTOP_NODE_EXECUTABLE;
    const originalCli = process.env.PLANWEAVE_DESKTOP_AGENT_HOST_CLI_PATH;
    process.env[inheritedKey] = "inherited";
    process.env.PLANWEAVE_DESKTOP_NODE_EXECUTABLE = "/stale/node";
    process.env.PLANWEAVE_DESKTOP_AGENT_HOST_CLI_PATH = "/stale/agent-host.js";

    try {
      const startEnvironment = createDesktopDevelopmentLaunchEnvironment();
      const devEnvironment = createDesktopDevelopmentLaunchEnvironment("http://127.0.0.1:5173/");

      expect(startEnvironment[inheritedKey]).toBe("inherited");
      expect(startEnvironment.PLANWEAVE_DESKTOP_NODE_EXECUTABLE).toBe(process.execPath);
      expect(startEnvironment.PLANWEAVE_DESKTOP_AGENT_HOST_CLI_PATH).toBe(
        resolve(desktopRoot, "../agent-host/dist/bin.js")
      );
      expect(startEnvironment.PLANWEAVE_DESKTOP_DEV_SERVER_URL).toBeUndefined();
      expect(devEnvironment.PLANWEAVE_DESKTOP_DEV_SERVER_URL).toBe("http://127.0.0.1:5173/");
    } finally {
      if (originalInherited === undefined) delete process.env[inheritedKey];
      else process.env[inheritedKey] = originalInherited;
      if (originalNode === undefined) delete process.env.PLANWEAVE_DESKTOP_NODE_EXECUTABLE;
      else process.env.PLANWEAVE_DESKTOP_NODE_EXECUTABLE = originalNode;
      if (originalCli === undefined) delete process.env.PLANWEAVE_DESKTOP_AGENT_HOST_CLI_PATH;
      else process.env.PLANWEAVE_DESKTOP_AGENT_HOST_CLI_PATH = originalCli;
    }
  });

  it("owns only the launched child lifecycle and maps its terminal events", async () => {
    const { startDesktopChild } = await importScript<{
      startDesktopChild: (input: {
        command: string;
        args: string[];
        options: Record<string, unknown>;
        spawnChild: (
          command: string,
          args: string[],
          options: Record<string, unknown>
        ) => FakeChildProcess;
        parentProcess: FakeParentProcess;
        writeError: (error: unknown) => void;
      }) => FakeChildProcess;
    }>("desktop-launch-process.mjs");
    const parent = new EventEmitter() as FakeParentProcess;
    const child = new EventEmitter() as FakeChildProcess;
    const killedSignals: string[] = [];
    const errors: unknown[] = [];
    child.kill = (signal) => {
      killedSignals.push(signal);
      return true;
    };
    const spawnCalls: unknown[][] = [];

    const launched = startDesktopChild({
      command: "/electron",
      args: ["/main.js"],
      options: { cwd: "/desktop" },
      spawnChild: (...args) => {
        spawnCalls.push(args);
        return child;
      },
      parentProcess: parent,
      writeError: (error) => errors.push(error)
    });

    expect(launched).toBe(child);
    expect(spawnCalls).toEqual([["/electron", ["/main.js"], { cwd: "/desktop" }]]);
    parent.emit("SIGTERM");
    expect(killedSignals).toEqual(["SIGTERM"]);
    child.emit("exit", null, "SIGTERM");
    expect(parent.exitCode).toBe(0);
    expect(parent.listenerCount("SIGINT")).toBe(0);
    expect(parent.listenerCount("SIGTERM")).toBe(0);
    expect(errors).toEqual([]);
  });

  it("fails closed for spawn errors and unexpected signal exits", async () => {
    const { startDesktopChild } = await importScript<{
      startDesktopChild: (input: {
        command: string;
        args: string[];
        options: Record<string, unknown>;
        spawnChild: () => FakeChildProcess;
        parentProcess: FakeParentProcess;
        writeError: (error: unknown) => void;
      }) => FakeChildProcess;
    }>("desktop-launch-process.mjs");
    const errors: unknown[] = [];
    const errorParent = new EventEmitter() as FakeParentProcess;
    const errorChild = new EventEmitter() as FakeChildProcess;
    errorChild.kill = () => true;
    startDesktopChild({
      command: "/electron",
      args: [],
      options: {},
      spawnChild: () => errorChild,
      parentProcess: errorParent,
      writeError: (error) => errors.push(error)
    });
    const spawnError = new Error("spawn failed");
    errorChild.emit("error", spawnError);
    expect(errorParent.exitCode).toBe(1);
    expect(errors).toEqual([spawnError]);
    errorChild.emit("exit", 0, null);
    expect(errorParent.exitCode).toBe(1);

    const signalParent = new EventEmitter() as FakeParentProcess;
    const signalChild = new EventEmitter() as FakeChildProcess;
    signalChild.kill = () => true;
    startDesktopChild({
      command: "/electron",
      args: [],
      options: {},
      spawnChild: () => signalChild,
      parentProcess: signalParent,
      writeError: (error) => errors.push(error)
    });
    signalChild.emit("exit", null, "SIGKILL");
    expect(signalParent.exitCode).toBe(1);

    const failedKillParent = new EventEmitter() as FakeParentProcess;
    const failedKillChild = new EventEmitter() as FakeChildProcess;
    failedKillChild.kill = () => false;
    startDesktopChild({
      command: "/electron",
      args: [],
      options: {},
      spawnChild: () => failedKillChild,
      parentProcess: failedKillParent,
      writeError: (error) => errors.push(error)
    });
    failedKillParent.emit("SIGINT");
    expect(failedKillParent.exitCode).toBe(1);
    failedKillChild.emit("exit", 0, null);
    expect(failedKillParent.exitCode).toBe(1);
  });
});

it("creates fresh background child profiles without inheriting smoke or renderer targets", async () => {
  const { createBackgroundTestEnvironment } = await importScript<{
    createBackgroundTestEnvironment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  }>("desktop-background-test.mjs");
  const inherited = {
    HOME: "/real",
    CODEX_HOME: "/real",
    XDG_CONFIG_HOME: "/real",
    PLANWEAVE_HOME: "/real",
    PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR: "/real",
    PLANWEAVE_DESKTOP_SETTINGS_FILE: "/real",
    PLANWEAVE_DESKTOP_DEV_SERVER_URL: "http://localhost:5173/",
    PLANWEAVE_DESKTOP_SMOKE: "1"
  };
  const first = createBackgroundTestEnvironment(inherited);
  const next = createBackgroundTestEnvironment(first);
  expect(first.PLANWEAVE_DESKTOP_BACKGROUND_SESSION).toBeDefined();
  expect(first.PLANWEAVE_DESKTOP_BACKGROUND_SESSION).not.toEqual(
    next.PLANWEAVE_DESKTOP_BACKGROUND_SESSION
  );
  expect(first.PLANWEAVE_DESKTOP_BACKGROUND_TEST).toBe("1");
  expect(first.PLANWEAVE_DESKTOP_DEV_SERVER_URL).toBeUndefined();
  expect(first.PLANWEAVE_DESKTOP_SMOKE).toBeUndefined();
  for (const key of [
    "HOME",
    "CODEX_HOME",
    "XDG_CONFIG_HOME",
    "PLANWEAVE_HOME",
    "PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR",
    "PLANWEAVE_DESKTOP_SETTINGS_FILE"
  ] as const) {
    expect(inherited[key]).toBe("/real");
    expect(first[key]).toContain("planweave-background-");
    expect(first[key]).not.toEqual(next[key]);
  }
});

it("rejects an old main or preload before launching packaged background checks", async () => {
  const { createPackage } = await import("@electron/asar");
  const { mkdir, mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { assertBackgroundTestBuild } = await importScript<{
    assertBackgroundTestBuild: (path: string) => void;
  }>("desktop-background-test.mjs");
  const root = await mkdtemp(resolve(tmpdir(), "planweave-guard-"));
  const source = resolve(root, "source");
  for (const part of ["main", "preload"]) {
    await mkdir(resolve(source, "dist", part), { recursive: true });
  }
  for (const missing of ["main", "session", "download", "filesystem", "preload", "neither"]) {
    const asar = resolve(root, `${missing}.asar`);
    await writeFile(
      resolve(source, "dist/main/main.js"),
      [
        missing === "main" ? "" : "PLANWEAVE_DESKTOP_BACKGROUND_TEST",
        missing === "session" ? "" : "PLANWEAVE_DESKTOP_BACKGROUND_SESSION",
        missing === "download" ? "" : "will-download",
        missing === "filesystem" ? "" : "Background filesystem isolation is not initialized."
      ].join(" ")
    );
    await writeFile(
      resolve(source, "dist/preload/preload.js"),
      missing === "preload" ? "old" : "--planweave-background-test"
    );
    await createPackage(source, asar);
    if (missing === "neither") expect(() => assertBackgroundTestBuild(asar)).not.toThrow();
    else expect(() => assertBackgroundTestBuild(asar)).toThrow("Rebuild Desktop");
  }
});

const handlers = vi.hoisted(
  () => new Map<string, (event: object, payload?: unknown) => Promise<unknown>>()
);
vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    setActivationPolicy: vi.fn(),
    setPath: vi.fn(),
    on: vi.fn(),
    exit: vi.fn()
  },
  ipcMain: {
    handle: (channel: string, handler: (event: object, payload?: unknown) => Promise<unknown>) =>
      handlers.set(channel, handler)
  },
  BrowserWindow: { getAllWindows: () => [] }
}));

it("rejects a replaced launch directory before assigning Electron paths", async () => {
  const { createBackgroundTestEnvironment } = await importScript<{
    createBackgroundTestEnvironment: (
      env: NodeJS.ProcessEnv,
      directories: ReturnType<typeof createTestDirectories>
    ) => Record<string, string>;
  }>("desktop-background-test.mjs");
  const directories = createTestDirectories();
  const env = createBackgroundTestEnvironment({}, directories);
  const home = env.PLANWEAVE_HOME;
  await rename(home, `${home}-saved`);
  await mkdir(home);
  await writeFile(join(home, "sentinel"), "replacement");
  const { configureBackgroundTest } = await import("../main/backgroundTest");
  const { app } = await import("electron");
  vi.stubEnv("PLANWEAVE_DESKTOP_BACKGROUND_TEST", "1");
  vi.stubEnv("PLANWEAVE_DESKTOP_BACKGROUND_SESSION", env.PLANWEAVE_DESKTOP_BACKGROUND_SESSION);
  try {
    expect(configureBackgroundTest).toThrow("identity mismatch");
    expect(app.setPath).not.toHaveBeenCalled();
    expect(directories.cleanup).toThrow("Test directory cleanup failed");
    expect(await readFile(join(home, "sentinel"), "utf8")).toBe("replacement");
    await expect(readdir(env.PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR)).rejects.toMatchObject({
      code: "ENOENT"
    });
    directories.cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("background session isolation", () => {
  let home: string;
  let profile: string;
  let foreign: string;
  let file: string;
  let sentinel: string;
  let store: DesktopSettingsStore;
  beforeAll(async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "planweave-isolation-")));
    home = join(root, "home");
    foreign = join(root, "home-other");
    profile = join(root, "profile");
    sentinel = join(foreign, "config", "global-prompt.md");
    for (const path of [home, profile, foreign])
      await mkdir(join(path, "config"), { recursive: true });
    await writeFile(sentinel, "outside");
    isolatePlanweaveHome(home, profile);
  });
  beforeEach(async () => {
    process.env.PLANWEAVE_HOME = home;
    file = join(await mkdtemp(join(profile, "settings-")), "desktop-settings.json");
    store = new DesktopSettingsStore({ settingsFile: file, planweaveHomeBaseline: foreign });
    const { registerDesktopSettingsHandlers } = await import("../main/desktopSettingsHandlers");
    registerDesktopSettingsHandlers(store);
  });
  describe("background Home file operations", registerBackgroundHomeIOTests);
  const call = (method: keyof typeof desktopSettingsInvokeChannels, payload?: unknown) => {
    const handler = handlers.get(desktopSettingsInvokeChannels[method]);
    if (!handler) throw new Error("Missing Desktop settings handler.");
    return handler({ sender: {} }, payload);
  };
  it("rejects invalid startup and reloaded settings before applying or merging", async () => {
    await writeFile(file, JSON.stringify({ planweaveHome: foreign }));
    const invalid = await readFile(file);
    expect(() => applyPersistedPlanweaveHomeSetting(file, foreign)).toThrow(/isolation/);
    await expect(call("getDesktopSettings")).rejects.toThrow(/isolation/);
    await expect(call("saveDesktopSettings", { language: "en" })).rejects.toThrow(/isolation/);
    expect(await readFile(file)).toEqual(invalid);
    expect(resolvePlanweaveHome()).toBe(home);
  });
  it("validates migration and saved paths before changing the file, active Home or project state", async () => {
    await expect(
      call("migrateLegacyDesktopSettings", JSON.stringify({ planweaveHome: foreign }))
    ).rejects.toThrow(/isolation/);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    const a = join(home, "homes", "A");
    const b = join(home, "homes", "B");
    await call("migrateLegacyDesktopSettings", { planweaveHome: a });
    await updateGlobalPrompt("A");
    await call("saveDesktopSettings", { planweaveHome: b });
    await updateGlobalPrompt("B");
    await call("saveDesktopSettings", { planweaveHome: a });
    expect(await readGlobalPrompt()).toBe("A");
    const saved = await readFile(file);
    await symlink(foreign, join(home, "alias"), "junction");
    for (const planweaveHome of [
      foreign,
      profile,
      "~",
      "~/other",
      "relative",
      `${home}${sep}..${sep}home-other`,
      join(home, "alias", "not-created")
    ]) {
      await expect(call("saveDesktopSettings", { planweaveHome })).rejects.toThrow(/isolation/);
      expect(await readFile(file)).toEqual(saved);
      expect(process.env.PLANWEAVE_HOME).toBe(a);
    }
    await expect(
      store.write({ ...defaultDesktopSettings, planweaveHome: foreign })
    ).rejects.toThrow(/isolation/);
    await expect(store.migrateLegacy({ planweaveHome: foreign })).rejects.toThrow(/isolation/);
    expect(await readFile(file)).toEqual(saved);
    expect(await readGlobalPrompt()).toBe("A");
    await call("saveDesktopSettings", { planweaveHome: "" });
    expect(resolvePlanweaveHome()).toBe(home);
  });
  it("revalidates the selected Home after replacement and ignores untrusted fallbacks", async () => {
    const a = join(home, "replaceable");
    await call("saveDesktopSettings", { planweaveHome: a });
    await updateGlobalPrompt("before");
    const saved = await readFile(file);
    await rename(a, join(home, "saved"));
    await symlink(foreign, a, "junction");
    await expect(readGlobalPrompt()).rejects.toThrow(/isolation/);
    await expect(updateGlobalPrompt("escape")).rejects.toThrow(/isolation/);
    await expect(store.read()).rejects.toThrow(/isolation/);
    expect(await readFile(file)).toEqual(saved);
    await rename(a, join(home, "rejected-link"));
    await rename(join(home, "saved"), a);
    await updateGlobalPrompt("after");
    expect(await readGlobalPrompt()).toBe("after");
    await call("saveDesktopSettings", { planweaveHome: "" });
    expect(resolvePlanweaveHome()).toBe(home);
    process.env.PLANWEAVE_HOME = foreign;
    expect(() => resolvePlanweaveHome()).toThrow(/isolation/);
    await expect(updateGlobalPrompt("escape")).rejects.toThrow(/isolation/);
    delete process.env.PLANWEAVE_HOME;
    expect(resolvePlanweaveHome()).toBe(home);
    expect(await readFile(sentinel, "utf8")).toBe("outside");
  });
  it("rejects linked config paths, explicit initialization outside the session and replaced settings", async () => {
    const a = join(home, "linked");
    await mkdir(a);
    await symlink(join(foreign, "config"), join(a, "config"), "junction");
    await expect(call("saveDesktopSettings", { planweaveHome: a })).rejects.toThrow(/isolation/);
    await expect(initManagedWorkspace({ name: "outside", planweaveHome: foreign })).rejects.toThrow(
      /isolation/
    );
    expect(await readdir(foreign)).toEqual(["config"]);
    const parent = join(profile, "replaceable");
    await mkdir(parent);
    const settings = join(parent, "settings.json");
    const isolation = planweaveHomeIsolation();
    if (!isolation) throw new Error("Missing test session");
    const prior = await readdir(profile);
    expect(() =>
      isolation.profile.writeText(settings, "invalid", () => {
        renameSync(parent, `${parent}-saved`);
        symlinkSync(foreign, parent, "junction");
      })
    ).toThrow(/isolation/);
    expect(await readdir(foreign)).toEqual(["config"]);
    expect((await readdir(profile)).sort()).toEqual([...prior, "replaceable-saved"].sort());
    expect(await readFile(sentinel, "utf8")).toBe("outside");
  });
  it("guards each session once and cancels unsafe download targets without opening dialogs", async () => {
    const first = { on: vi.fn() };
    const second = { on: vi.fn() };
    for (const session of [first, first, second, first]) guardBackgroundDownloads(session);
    for (const session of [first, second]) {
      expect(session.on).toHaveBeenCalledTimes(1);
      expect(session.on).toHaveBeenCalledWith("will-download", expect.any(Function));
    }
    const handle = first.on.mock.calls[0][1];
    const event = { preventDefault: vi.fn() };
    const paths = new Set<string>();
    for (const name of ["sample.txt", "sample.txt", "../../escape", ""]) {
      let path = "";
      handle(event, {
        getFilename: () => name,
        setSavePath: (value: string) => {
          path = value;
        },
        getSavePath: () => path
      });
      expect(path.startsWith(join(profile, "downloads") + sep)).toBe(true);
      expect(path).toMatch(/[\da-f-]{36}\.bin$/);
      paths.add(path);
    }
    expect(paths.size).toBe(4);
    expect(event.preventDefault).not.toHaveBeenCalled();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      handle(event, {
        setSavePath: () => {
          throw new Error("failed");
        }
      });
      handle(event, { setSavePath: vi.fn(), getSavePath: () => "" });
      await rename(join(profile, "downloads"), join(profile, "old"));
      await symlink(foreign, join(profile, "downloads"), "junction");
      const setSavePath = vi.fn();
      handle(event, { setSavePath });
      expect(setSavePath).not.toHaveBeenCalled();
      expect(event.preventDefault).toHaveBeenCalledTimes(3);
      expect(error).toHaveBeenCalledTimes(3);
    } finally {
      error.mockRestore();
    }
  });
});

it("keeps windows hidden and fails the background run on activation, show or focus", async () => {
  const { app } = await import("electron");
  const { configureBackgroundTest, desktopWindowOptions, backgroundWebPreferences } = await import(
    "../main/backgroundTest"
  );
  const events = new EventEmitter();
  const window = Object.assign(new EventEmitter(), { id: 7 });
  vi.mocked(app.on).mockImplementation((name: string, listener: (...args: unknown[]) => void) => {
    events.on(name, listener);
    return app;
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (const key of [
    "PLANWEAVE_HOME",
    "PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR",
    "PLANWEAVE_DESKTOP_SETTINGS_FILE",
    "PLANWEAVE_DESKTOP_BACKGROUND_SESSION"
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv("PLANWEAVE_DESKTOP_BACKGROUND_TEST", "1");
  try {
    configureBackgroundTest();
    expect(desktopWindowOptions(true)).toEqual({
      show: false,
      focusable: false,
      skipTaskbar: true
    });
    expect(backgroundWebPreferences().disableDialogs).toBe(true);
    events.emit("browser-window-created", {}, window);
    expect(app.exit).not.toHaveBeenCalled();
    window.emit("show");
    window.emit("focus");
    events.emit("did-become-active");
    expect(app.exit).toHaveBeenCalledTimes(3);
    expect(app.exit).toHaveBeenCalledWith(1);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
