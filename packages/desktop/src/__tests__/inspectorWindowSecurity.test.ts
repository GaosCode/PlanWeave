import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

interface MockWindowOptions {
  webPreferences?: {
    contextIsolation?: boolean;
    nodeIntegration?: boolean;
    sandbox?: boolean;
  };
}

const electronMock = vi.hoisted(() => {
  const windows: Array<{
    options: MockWindowOptions;
    window: {
      focus: ReturnType<typeof vi.fn>;
      isDestroyed: ReturnType<typeof vi.fn>;
      loadFile: ReturnType<typeof vi.fn>;
      loadURL: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      show: ReturnType<typeof vi.fn>;
      webContents: {
        on: ReturnType<typeof vi.fn>;
        setWindowOpenHandler: ReturnType<typeof vi.fn>;
      };
    };
  }> = [];
  const browserWindow = vi.fn(function BrowserWindowMock(options: MockWindowOptions) {
    const window = {
      focus: vi.fn(),
      isDestroyed: vi.fn(() => false),
      loadFile: vi.fn(async () => undefined),
      loadURL: vi.fn(async () => undefined),
      on: vi.fn(),
      show: vi.fn(),
      webContents: {
        on: vi.fn(),
        setWindowOpenHandler: vi.fn()
      }
    };
    windows.push({ options, window });
    return window;
  });

  return {
    clipboard: { readText: vi.fn(), writeText: vi.fn() },
    app: {
      isPackaged: false,
      setPath: vi.fn(),
      on: vi.fn(),
      setActivationPolicy: vi.fn(),
      getLocale: vi.fn(() => "en-US")
    },
    browserWindow,
    shell: { openExternal: vi.fn() },
    windows
  };
});

vi.mock("electron", () => ({
  app: electronMock.app,
  clipboard: electronMock.clipboard,
  BrowserWindow: electronMock.browserWindow,
  shell: electronMock.shell
}));

afterEach(() => {
  vi.unstubAllEnvs();
  electronMock.app.isPackaged = false;
  vi.clearAllMocks();
  electronMock.browserWindow.mockClear();
  electronMock.shell.openExternal.mockClear();
  electronMock.windows.length = 0;
  vi.resetModules();
});

function windowOpenHandler(
  window: (typeof electronMock.windows)[number]["window"]
): (details: { url: string }) => { action: "deny" } {
  return window.webContents.setWindowOpenHandler.mock.calls[0]?.[0] as (details: {
    url: string;
  }) => { action: "deny" };
}

function navigationHandler(
  window: (typeof electronMock.windows)[number]["window"]
): (event: { preventDefault: () => void }, url: string) => void {
  return window.webContents.on.mock.calls.find((call) => call[0] === "will-navigate")?.[1] as (
    event: { preventDefault: () => void },
    url: string
  ) => void;
}

describe("task inspector window security", () => {
  it("sandboxes the task inspector and permits its dev-server URL with query parameters", async () => {
    vi.stubEnv("PLANWEAVE_DESKTOP_DEV_SERVER_URL", "http://127.0.0.1:5173/app");
    const { openTaskInspectorWindow } = await import("../main/taskInspectorWindow");

    await openTaskInspectorWindow({
      canvas: { canvasId: "audit", projectRoot: "/workspace/project" },
      language: "en",
      taskId: "T-026"
    });

    const [created] = electronMock.windows;
    expect(created).toBeDefined();
    if (!created) {
      return;
    }
    expect(created.options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    });
    expect(windowOpenHandler(created.window)({ url: "https://example.com/" })).toEqual({
      action: "deny"
    });
    expect(electronMock.shell.openExternal).not.toHaveBeenCalled();

    const loadedUrl = created.window.loadURL.mock.calls[0]?.[0] as string;
    const loaded = new URL(loadedUrl);
    expect(loaded.origin).toBe("http://127.0.0.1:5173");
    expect(Object.fromEntries(loaded.searchParams)).toMatchObject({
      canvasId: "audit",
      projectRoot: "/workspace/project",
      taskId: "T-026",
      window: "task-inspector"
    });

    const handleNavigation = navigationHandler(created.window);
    const allowedNavigation = { preventDefault: vi.fn() };
    handleNavigation(allowedNavigation, loadedUrl);
    expect(allowedNavigation.preventDefault).not.toHaveBeenCalled();

    const deniedNavigation = { preventDefault: vi.fn() };
    handleNavigation(deniedNavigation, "https://example.com/");
    expect(deniedNavigation.preventDefault).toHaveBeenCalledOnce();
  });
});

describe("block inspector window security", () => {
  it("sandboxes the block inspector and permits its packaged renderer file", async () => {
    const { openBlockInspectorWindow } = await import("../main/blockInspectorWindow");

    await openBlockInspectorWindow({
      blockRef: "T-026#B-001",
      canvas: { canvasId: "audit", projectRoot: "/workspace/project" },
      language: "en"
    });

    const [created] = electronMock.windows;
    expect(created).toBeDefined();
    if (!created) {
      return;
    }
    expect(created.options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    });
    expect(windowOpenHandler(created.window)({ url: "https://example.com/" })).toEqual({
      action: "deny"
    });
    expect(electronMock.shell.openExternal).not.toHaveBeenCalled();

    const [rendererEntry, loadOptions] = created.window.loadFile.mock.calls[0] as [
      string,
      { query: Record<string, string> }
    ];
    expect(loadOptions.query).toMatchObject({
      blockRef: "T-026#B-001",
      canvasId: "audit",
      projectRoot: "/workspace/project",
      window: "block-inspector"
    });

    const handleNavigation = navigationHandler(created.window);
    const allowedNavigation = { preventDefault: vi.fn() };
    handleNavigation(allowedNavigation, pathToFileURL(rendererEntry).href);
    expect(allowedNavigation.preventDefault).not.toHaveBeenCalled();

    const deniedNavigation = { preventDefault: vi.fn() };
    handleNavigation(deniedNavigation, "https://example.com/");
    expect(deniedNavigation.preventDefault).toHaveBeenCalledOnce();
  });
});

vi.mock("../main/windowAppearance.js", () => ({
  windowBackgroundColor: () => "#ffffff",
  applyLiquidGlassToWindow: vi.fn()
}));

describe("desktop presentation policy", () => {
  it.each([
    false,
    true
  ])("keeps main and reused inspectors consistent (background=%s)", async (background) => {
    vi.stubEnv("PLANWEAVE_DESKTOP_BACKGROUND_TEST", background ? "1" : undefined);
    const { createWindow } = await import("../main/window");
    const { openTaskInspectorWindow } = await import("../main/taskInspectorWindow");
    const { openBlockInspectorWindow } = await import("../main/blockInspectorWindow");
    await createWindow({ isDev: false, isSmoke: false });
    const input = { language: "en", canvas: { projectRoot: "/isolated" } };
    for (let i = 0; i < 2; i++) {
      await openTaskInspectorWindow({ ...input, taskId: "T-001" });
      await openBlockInspectorWindow({ ...input, blockRef: "T-001#B-001" });
    }
    expect(electronMock.windows).toHaveLength(3);
    for (const [index, { options, window }] of electronMock.windows.entries()) {
      expect(options).toMatchObject({ show: index === 0 && !background });
      if (background) {
        expect(options).toMatchObject({
          focusable: false,
          skipTaskbar: true,
          webPreferences: { backgroundThrottling: false, disableDialogs: true }
        });
        windowOpenHandler(window)({ url: "https://github.com/GaosCode/PlanWeave/releases/latest" });
        expect(electronMock.shell.openExternal).not.toHaveBeenCalled();
      } else {
        expect(options).not.toHaveProperty("focusable");
      }
      expect(window.show).toHaveBeenCalledTimes(index > 0 && !background ? 1 : 0);
      expect(window.focus).toHaveBeenCalledTimes(index > 0 && !background ? 1 : 0);
    }
  });

  it.each([
    "PLANWEAVE_DESKTOP_BACKGROUND_TEST",
    "PLANWEAVE_DESKTOP_SMOKE",
    "PLANWEAVE_DESKTOP_STARTUP_SMOKE"
  ])("isolates %s before readiness", async (flag) => {
    vi.stubEnv(flag, "1");
    vi.stubEnv("PLANWEAVE_HOME", "/real/home");
    vi.stubEnv("PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR", "/real/profile");
    vi.stubEnv("PLANWEAVE_DESKTOP_SETTINGS_FILE", "/real/settings");
    electronMock.app.isPackaged = flag !== "PLANWEAVE_DESKTOP_BACKGROUND_TEST";
    const { configureBackgroundTest, requireForegroundDesktop } = await import(
      "../main/backgroundTest"
    );
    configureBackgroundTest();
    expect(process.env.PLANWEAVE_HOME).toContain("planweave-background-home-");
    const profile = process.env.PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR;
    expect(profile).toContain("planweave-background-profile-");
    expect(process.env.PLANWEAVE_DESKTOP_SETTINGS_FILE).toContain(profile);
    expect(electronMock.app.setPath.mock.calls).toEqual([
      ["userData", profile],
      ["sessionData", profile]
    ]);
    if (process.platform === "darwin") {
      expect(electronMock.app.setActivationPolicy).toHaveBeenCalledWith("accessory");
      expect(electronMock.app.setActivationPolicy).toHaveBeenCalledBefore(electronMock.app.setPath);
    }
    expect(requireForegroundDesktop).toThrow("Native UI");
    const { desktopClipboard } = await import("../main/desktopClipboard");
    desktopClipboard.writeText("synthetic");
    expect(desktopClipboard.readText()).toBe("synthetic");
    expect(electronMock.clipboard.readText).not.toHaveBeenCalled();
    expect(electronMock.clipboard.writeText).not.toHaveBeenCalled();
  });

  it("ignores inherited development flags for an installed app", async () => {
    vi.stubEnv("PLANWEAVE_DESKTOP_BACKGROUND_TEST", "1");
    electronMock.app.isPackaged = true;
    const { configureBackgroundTest, desktopWindowOptions } = await import(
      "../main/backgroundTest"
    );
    configureBackgroundTest();
    expect(electronMock.app.setPath).not.toHaveBeenCalled();
    expect(electronMock.app.setActivationPolicy).not.toHaveBeenCalled();
    expect(desktopWindowOptions(true)).toEqual({ show: true });
    const { desktopClipboard } = await import("../main/desktopClipboard");
    desktopClipboard.writeText("normal");
    expect(electronMock.clipboard.writeText).toHaveBeenCalledWith("normal");
  });
});
