import {
  assertBackgroundTestBuild,
  createBackgroundTestEnvironment
} from "./desktop-background-test.mjs";
import { resolve } from "node:path";
import { desktopPackageRoot } from "./electron-build.mjs";

const agentHostCliPath = resolve(desktopPackageRoot, "..", "agent-host", "dist", "bin.js");

export function createDesktopDevelopmentLaunchEnvironment(rendererUrl, directories) {
  const background = process.env.PLANWEAVE_DESKTOP_BACKGROUND_TEST === "1";
  if (background) assertBackgroundTestBuild();
  const environment = {
    ...(background ? createBackgroundTestEnvironment(process.env, directories) : process.env),
    PLANWEAVE_DESKTOP_NODE_EXECUTABLE: process.execPath,
    PLANWEAVE_DESKTOP_AGENT_HOST_CLI_PATH: agentHostCliPath
  };
  if (rendererUrl) environment.PLANWEAVE_DESKTOP_DEV_SERVER_URL = rendererUrl;
  return environment;
}
