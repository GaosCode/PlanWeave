import { app } from "electron";
import { z } from "zod";
import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export function isBackgroundTest(): boolean {
  return (
    process.env.PLANWEAVE_DESKTOP_SMOKE === "1" ||
    process.env.PLANWEAVE_DESKTOP_STARTUP_SMOKE === "1" ||
    (process.env.PLANWEAVE_DESKTOP_BACKGROUND_TEST === "1" && !app.isPackaged)
  );
}

const sessionDirectory = z.object({ path: z.string(), dev: z.string(), ino: z.string() }).strict();
const sessionSchema = z.object({ home: sessionDirectory, profile: sessionDirectory }).strict();
let session: Readonly<{ home: string; profile: string }> | undefined;

export function backgroundSession() {
  if (!session) throw new Error("Background session was not initialized.");
  return session;
}

function isolatedDirectory(
  candidate: z.infer<typeof sessionDirectory> | undefined,
  kind: "home" | "profile"
): string {
  const prefix = `planweave-background-${kind}-`;
  const root = realpathSync(tmpdir());
  if (!candidate) return mkdtempSync(join(root, prefix));
  const { path, dev, ino } = candidate;
  const entry = lstatSync(path, { bigint: true });
  if (
    dirname(path) !== root ||
    !basename(path).startsWith(prefix) ||
    !entry.isDirectory() ||
    realpathSync(path) !== path ||
    String(entry.dev) !== dev ||
    String(entry.ino) !== ino
  ) {
    throw new Error("Background session directory identity mismatch.");
  }
  return path;
}

export function configureBackgroundTest(): void {
  if (!isBackgroundTest()) return;
  if (process.platform === "darwin") app.setActivationPolicy("accessory");
  const raw = process.env.PLANWEAVE_DESKTOP_BACKGROUND_SESSION;
  const launch = raw === undefined ? undefined : sessionSchema.parse(JSON.parse(raw));
  const home = isolatedDirectory(launch?.home, "home");
  const profile = isolatedDirectory(launch?.profile, "profile");
  session = Object.freeze({ home, profile });
  process.env.PLANWEAVE_HOME = home;
  process.env.PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR = profile;
  process.env.PLANWEAVE_DESKTOP_SETTINGS_FILE = join(profile, "config", "desktop-settings.json");
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  app.on("did-become-active", () => {
    console.error(
      JSON.stringify({ event: "background-app-activated", pid: process.pid, time: Date.now() })
    );
    app.exit(1);
  });
  app.on("browser-window-created", (_event, window) => {
    const windowId = window.id;
    const report = (event: string) =>
      console.log(JSON.stringify({ event, pid: process.pid, windowId, time: Date.now() }));
    report("background-window-created");
    window.once("closed", () => report("background-window-closed"));
    const fail = (event: string) => {
      report(event);
      app.exit(1);
    };
    window.on("show", () => fail("background-window-show"));
    window.on("focus", () => fail("background-window-focus"));
  });
}

export function desktopWindowOptions(show: boolean) {
  return isBackgroundTest() ? { show: false, focusable: false, skipTaskbar: true } : { show };
}

export function backgroundWebPreferences() {
  return isBackgroundTest()
    ? {
        backgroundThrottling: false,
        disableDialogs: true,
        additionalArguments: ["--planweave-background-test"]
      }
    : {};
}

export function requireForegroundDesktop(): void {
  if (isBackgroundTest()) throw new Error("Native UI is unavailable during background testing.");
}
