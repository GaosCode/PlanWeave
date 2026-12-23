import { extractFile } from "@electron/asar";
import { mkdtempSync, readFileSync } from "node:fs";
import { createTestDirectories } from "../../../scripts/test-temporary-directories.mjs";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const mainEntry = resolve(desktopRoot, "dist/main/main.js");

export function assertBackgroundTestBuild(asarPath) {
  const read = (path) =>
    asarPath ? extractFile(asarPath, normalize(path)) : readFileSync(resolve(desktopRoot, path));
  const main = read("dist/main/main.js");
  if (
    !main.includes("PLANWEAVE_DESKTOP_BACKGROUND_TEST") ||
    !main.includes("PLANWEAVE_DESKTOP_BACKGROUND_SESSION") ||
    !main.includes("will-download") ||
    !main.includes("Background filesystem isolation is not initialized.") ||
    !read("dist/preload/preload.js").includes("--planweave-background-test")
  ) {
    throw new Error("Rebuild Desktop before background testing. This build lacks isolation.");
  }
}

export function createBackgroundTestEnvironment(
  inherited = process.env,
  directories = createTestDirectories()
) {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (key.startsWith("PLANWEAVE_DESKTOP_") || key === "ELECTRON_RUN_AS_NODE") delete env[key];
  }
  const home = directories.create("planweave-background-home-");
  const profile = directories.create("planweave-background-profile-");
  const userData = profile.path;
  const sandbox = mkdtempSync(join(userData, "home-"));
  return {
    ...env,
    HOME: sandbox,
    USERPROFILE: sandbox,
    APPDATA: join(sandbox, "AppData", "Roaming"),
    LOCALAPPDATA: join(sandbox, "AppData", "Local"),
    XDG_CONFIG_HOME: join(sandbox, ".config"),
    XDG_CACHE_HOME: join(sandbox, ".cache"),
    XDG_STATE_HOME: join(sandbox, ".local", "state"),
    XDG_DATA_HOME: join(sandbox, ".local", "share"),
    CODEX_HOME: join(sandbox, ".codex"),
    CLAUDE_CONFIG_DIR: join(sandbox, ".claude"),
    PLANWEAVE_DESKTOP_BACKGROUND_SESSION: JSON.stringify({ home, profile }),
    PLANWEAVE_DESKTOP_BACKGROUND_TEST: "1",
    PLANWEAVE_HOME: home.path,
    PLANWEAVE_DESKTOP_SETTINGS_FILE: join(userData, "config", "desktop-settings.json"),
    PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR: userData
  };
}

export async function createBackgroundTestLaunch() {
  assertBackgroundTestBuild();
  const { default: executablePath } = await import("electron");
  const directories = createTestDirectories();
  const env = createBackgroundTestEnvironment(process.env, directories);
  return {
    cleanup: directories.cleanup,
    cwd: desktopRoot,
    executablePath,
    args: [mainEntry, `--user-data-dir=${env.PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR}`],
    env
  };
}
