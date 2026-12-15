#!/usr/bin/env node
import { spawn } from "node:child_process";
import electronPath from "electron";
import { context } from "esbuild";
import { resolve } from "node:path";
import { createServer } from "vite";
import { createDesktopDevelopmentLaunchEnvironment } from "./desktop-launch-environment.mjs";
import { createTestDirectories } from "../../../scripts/test-temporary-directories.mjs";
import {
  desktopPackageRoot,
  electronBuildOptions,
  prepareElectronBuildOutput,
  writePreloadModuleMetadata
} from "./electron-build.mjs";

const rendererPort = 5173;
let electronProcess = null;
let electronRestartRequested = false;
let restartTimer = null;
let lifecycleReady = false;
let stopping = false;
let viteServer;
let buildContexts = [];

function launchElectron(rendererUrl) {
  const directories = createTestDirectories();
  const child = spawn(electronPath, [resolve(desktopPackageRoot, "dist", "main", "main.js")], {
    cwd: desktopPackageRoot,
    env: createDesktopDevelopmentLaunchEnvironment(rendererUrl, directories),
    stdio: "inherit"
  });
  electronProcess = child;
  child.once("close", directories.cleanup);
  child.once("error", (error) => {
    console.error(error);
    void shutdown(1);
  });
  child.once("exit", (code, signal) => {
    if (electronProcess !== child) return;
    electronProcess = null;
    if (electronRestartRequested && !stopping) {
      electronRestartRequested = false;
      launchElectron(rendererUrl);
      return;
    }
    if (!stopping) void shutdown(code ?? (signal ? 1 : 0));
  });
}

function requestElectronRestart(rendererUrl) {
  if (stopping) return;
  electronRestartRequested = true;
  if (!electronProcess) {
    electronRestartRequested = false;
    launchElectron(rendererUrl);
    return;
  }
  electronProcess.kill();
}

async function shutdown(exitCode) {
  if (stopping) return;
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  if (electronProcess) electronProcess.kill();
  await Promise.allSettled([
    viteServer?.close(),
    ...buildContexts.map((buildContext) => buildContext.dispose())
  ]);
  process.exitCode = exitCode;
}

await prepareElectronBuildOutput();
let rendererUrl = `http://127.0.0.1:${rendererPort}/`;
const onBuildEnd = (_name, result) => {
  if (!lifecycleReady || result.errors.length > 0 || stopping) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => requestElectronRestart(rendererUrl), 120);
};
const buildOptions = electronBuildOptions(onBuildEnd);
buildContexts = await Promise.all(Object.values(buildOptions).map((entry) => context(entry)));
await Promise.all(buildContexts.map((buildContext) => buildContext.rebuild()));
await writePreloadModuleMetadata();
await Promise.all(buildContexts.map((buildContext) => buildContext.watch()));

viteServer = await createServer({
  configFile: resolve(desktopPackageRoot, "vite.config.ts"),
  server: { host: "127.0.0.1", port: rendererPort, strictPort: true }
});
await viteServer.listen();
rendererUrl = viteServer.resolvedUrls?.local[0] ?? rendererUrl;
lifecycleReady = true;
launchElectron(rendererUrl);

process.once("SIGINT", () => void shutdown(0));
process.once("SIGTERM", () => void shutdown(0));
