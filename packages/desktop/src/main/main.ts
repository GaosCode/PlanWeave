import { background } from "./backgroundTestStartup.js";
import { bindBackgroundFileAccess } from "./backgroundFileAccess.js";
import { backgroundSession, requireForegroundDesktop } from "./backgroundTest.js";
import { guardBackgroundDownloads } from "./backgroundDownloads.js";
import { desktopClipboard } from "./desktopClipboard.js";
import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import { detectCliInstallation } from "./cliInstallation.js";
import { cliInstallCommand } from "../shared/cliInstallation.js";
import { cliInstallationInvokeChannels } from "../shared/ipcChannels.js";
import {
  isolatePlanweaveHome,
  planweaveHomeIsolation,
  shutdownDesktopAutoRuns
} from "@planweave-ai/runtime";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { registerApplicationMenu } from "./appMenu.js";
import { configureDesktopAgentShellEnvironment } from "./agentShellEnvironment.js";
import { checkForAppUpdate, registerAppUpdateHandlers } from "./appUpdate.js";
import {
  autoStartMcpTunnel,
  registerMcpTunnelHandlers,
  updateMcpTunnelConfig,
  stopMcpTunnelProcesses
} from "./mcpTunnel/mcpTunnelHandlers.js";
import {
  registerCollaborationHandlers,
  shutdownCollaborationHandlers
} from "./collaboration/collaborationHandlers.js";
import {
  registerOperatorControlHandlers,
  shutdownOperatorControlService
} from "./operatorControl/operatorControlHandlers.js";
import { registerDesktopSettingsHandlers } from "./desktopSettingsHandlers.js";
import { applyPersistedPlanweaveHomeSetting } from "./desktopSettingsStore.js";
import { initializeFirstLaunchExample } from "./firstLaunchExample.js";
import { registerPackageWatchHandlers } from "./packageWatch.js";
import { registerRuntimeBridgeHandlers } from "./runtimeBridgeHandlers.js";
import { registerWorkspaceExecutionHandlers } from "./workspaceExecutionHandlers.js";
import { registerRuntimeStateWatchHandlers } from "./runtimeStateWatch.js";
import { registerWindowAppearanceHandlers } from "./windowAppearance.js";
import { createWindow } from "./window.js";
import { runPackagedStartupSmoke, runSmokeCheck } from "./smoke.js";
import { startSingleInstanceLifecycle } from "./singleInstanceLifecycle.js";
import { runDesktopAgentHostServiceMode } from "./desktopAgentHostServiceMode.js";
import { createDesktopShutdownController } from "./appShutdown.js";
import {
  selectDesktopCredentialStorage,
  type DesktopCredentialStorage
} from "./credentialStorage/applicationCredentialStorage.js";
import { CredentialStoragePreferenceStore } from "./credentialStorage/credentialStoragePreferenceStore.js";
import { credentialStoragePaths } from "./credentialStorage/credentialStoragePaths.js";
import { registerCredentialStorageSettingsHandlers } from "./credentialStorage/credentialStorageSettingsHandlers.js";
import { migrateCredentialStorage } from "./credentialStorage/credentialStorageMigration.js";
import { mcpTunnelConfigStorePaths } from "./mcpTunnel/tunnelClientStore.js";
import type { CredentialStorageMode } from "../shared/credentialStorageSettings.js";

if (background) {
  const { home, profile } = backgroundSession();
  isolatePlanweaveHome(home, profile);
  bindBackgroundFileAccess(planweaveHomeIsolation());
  app.on("web-contents-created", (_event, contents) => guardBackgroundDownloads(contents.session));
}

const isDev = process.env.PLANWEAVE_DESKTOP_DEV_SERVER_URL !== undefined;
const isSmoke = process.env.PLANWEAVE_DESKTOP_SMOKE === "1";
const isStartupSmoke = process.env.PLANWEAVE_DESKTOP_STARTUP_SMOKE === "1";
const isSmokeRun = isSmoke || isStartupSmoke;
const startupSmokeErrorEvent = "PLANWEAVE_DESKTOP_STARTUP_SMOKE_ERROR";

async function writeStartupSmokeReport(payload: unknown): Promise<void> {
  const reportPath = process.env.PLANWEAVE_DESKTOP_STARTUP_SMOKE_REPORT_PATH;
  if (!reportPath) {
    throw new Error("Packaged startup smoke report path is required.");
  }
  await writeFile(reportPath, `${JSON.stringify(payload)}\n`, "utf8");
}

async function loadFirstLaunchExample(): Promise<void> {
  if (!app.isPackaged || isSmokeRun) {
    return;
  }
  try {
    await initializeFirstLaunchExample({
      userDataDir: app.getPath("userData"),
      examplePackageDir: join(process.resourcesPath, "planweave-example-package")
    });
  } catch (error) {
    const diagnostic = error instanceof Error ? error.message : String(error);
    console.error(`Could not load the first-launch example: ${diagnostic}`);
  }
}

async function loadDesktopAgentShellEnvironment(): Promise<void> {
  if (!app.isPackaged || isSmokeRun || process.platform === "win32") return;
  const result = await configureDesktopAgentShellEnvironment();
  if (result.kind === "unavailable") {
    console.warn(result.reason);
  }
}

function startDesktopApplication(): void {
  // Packaged app launches can inherit shell env from development tools; source runs still need PLANWEAVE_HOME for isolated demos and tests.
  if (app.isPackaged && !isDev && !isSmokeRun) {
    delete process.env.PLANWEAVE_HOME;
  }

  const planweaveHomeBaseline = process.env.PLANWEAVE_HOME;
  const planweaveHomeBaselineForSettingsStore = planweaveHomeBaseline ?? null;

  try {
    applyPersistedPlanweaveHomeSetting(undefined, planweaveHomeBaseline);
  } catch (caught) {
    console.error(caught instanceof Error ? caught.message : String(caught));
  }

  const preferencePaths = credentialStoragePaths("application");
  const credentialStoragePreferenceStore = new CredentialStoragePreferenceStore(
    preferencePaths.preferenceFile
  );
  const activeCredentialStorageMode = credentialStoragePreferenceStore.readSync().mode;
  const activeCredentialPaths = credentialStoragePaths(activeCredentialStorageMode);
  const systemCredentialStorage: DesktopCredentialStorage = {
    isEncryptionAvailable: () => !background && safeStorage.isEncryptionAvailable(),
    encryptString: (value) => {
      requireForegroundDesktop();
      return safeStorage.encryptString(value);
    },
    decryptString: (value) => {
      requireForegroundDesktop();
      return safeStorage.decryptString(value);
    }
  };
  const credentialStorage = selectDesktopCredentialStorage({
    mode: activeCredentialStorageMode,
    applicationKeyPath: activeCredentialPaths.applicationKeyFile,
    systemStorage: systemCredentialStorage
  });
  const credentialStorageForMode = (mode: CredentialStorageMode): DesktopCredentialStorage =>
    selectDesktopCredentialStorage({
      mode,
      applicationKeyPath: credentialStoragePaths(mode).applicationKeyFile,
      systemStorage: systemCredentialStorage
    });

  // Single Desktop main process per userData profile. Runtime locks still protect
  // independent writers, while this keeps Desktop handlers and windows primary-only.
  startSingleInstanceLifecycle({
    background,
    requestLock: () => app.requestSingleInstanceLock(),
    quit: () => app.quit(),
    onSecondInstance: (listener) => app.on("second-instance", listener),
    getPrimaryWindow: () => BrowserWindow.getAllWindows()[0],
    startPrimary: () => {
      registerRuntimeBridgeHandlers();
      registerDesktopSettingsHandlers(undefined, {
        planweaveHomeBaseline: planweaveHomeBaselineForSettingsStore
      });
      registerPackageWatchHandlers();
      registerRuntimeStateWatchHandlers();
      registerWindowAppearanceHandlers();
      registerAppUpdateHandlers();
      ipcMain.handle(cliInstallationInvokeChannels.detect, () =>
        background
          ? {
              cli: { status: "unknown" },
              node: { status: "unknown" },
              npm: { status: "unknown" },
              nodeSupported: false,
              shellEnvironmentError: "CLI detection is disabled during background testing."
            }
          : detectCliInstallation()
      );
      ipcMain.handle(cliInstallationInvokeChannels.copyInstallCommand, () =>
        desktopClipboard.writeText(cliInstallCommand)
      );
      registerCredentialStorageSettingsHandlers({
        store: credentialStoragePreferenceStore,
        activeMode: activeCredentialStorageMode,
        migration: {
          migrate: (targetMode) =>
            migrateCredentialStorage({
              sourceMode: activeCredentialStorageMode,
              targetMode,
              sourcePaths: activeCredentialPaths,
              targetPaths: credentialStoragePaths(targetMode),
              sourceStorage: credentialStorage,
              targetStorage: credentialStorageForMode(targetMode),
              mcpTunnelPaths: mcpTunnelConfigStorePaths(app.getPath("userData")),
              commitMcpConfig: updateMcpTunnelConfig
            })
        }
      });
      registerMcpTunnelHandlers({
        credentialStorage,
        credentialStorageMode: activeCredentialStorageMode,
        credentialStorageForMode
      });
      let collaboration: ReturnType<typeof registerCollaborationHandlers> | null = null;
      registerOperatorControlHandlers({
        safeStorage: credentialStorage,
        credentialsPath: activeCredentialPaths.operatorCredentialsFile,
        resolveHumanIdentityCredential: (input) =>
          collaboration?.resolveOperatorHumanIdentityCredential(input) ?? Promise.resolve(null)
      });
      collaboration = registerCollaborationHandlers({
        safeStorage: credentialStorage,
        credentialsPath: activeCredentialPaths.collaborationCredentialsFile,
        invitationsPath: activeCredentialPaths.collaborationInvitationsFile,
        coordinatorCredentialsPath: activeCredentialPaths.coordinatorCredentialsFile
      });
      registerWorkspaceExecutionHandlers({ collaboration });
      if (!background) registerApplicationMenu({ checkForUpdates: checkForAppUpdate });

      app.whenReady().then(() => {
        void (async () => {
          await loadDesktopAgentShellEnvironment();
          await loadFirstLaunchExample();
          const window = await createWindow({ isDev, isSmoke, isStartupSmoke });
          if (isSmoke) {
            shutdownController.requestExit(await runSmokeCheck(window));
            return;
          }
          if (isStartupSmoke) {
            const result = await runPackagedStartupSmoke(window);
            await writeStartupSmokeReport(result);
            console.log(JSON.stringify(result));
            return;
          }
          if (!background) void autoStartMcpTunnel();
          if (app.isPackaged && !isSmokeRun) {
            void checkForAppUpdate();
          }
        })().catch(async (error: unknown) => {
          const diagnostic = error instanceof Error ? error.message : String(error);
          if (isStartupSmoke) {
            try {
              await writeStartupSmokeReport({ event: startupSmokeErrorEvent, diagnostic });
            } catch (reportError) {
              console.error(
                reportError instanceof Error ? reportError.message : String(reportError)
              );
            }
          }
          console.error(diagnostic);
          shutdownController.requestExit(1);
        });
      });

      app.on("activate", () => {
        if (!background && BrowserWindow.getAllWindows().length === 0) {
          void createWindow({ isDev, isSmoke, isStartupSmoke });
        }
      });

      const shutdownController = createDesktopShutdownController({
        closeRendererWindows: () => {
          for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) window.destroy();
          }
        },
        cleanupTasks: [
          stopMcpTunnelProcesses,
          async () => {
            const collaborationResult = await Promise.allSettled([shutdownCollaborationHandlers()]);
            const operatorResult = await Promise.allSettled([shutdownOperatorControlService()]);
            const failures = [...collaborationResult, ...operatorResult].flatMap((result) =>
              result.status === "rejected" ? [result.reason] : []
            );
            if (failures.length > 1)
              throw new AggregateError(failures, "desktop_services_shutdown_failed");
            if (failures.length === 1) throw failures[0];
          },
          () => shutdownDesktopAutoRuns("PlanWeave Desktop is quitting.")
        ],
        reportError: (error) => {
          console.error(error instanceof Error ? error.message : String(error));
        },
        requestQuit: () => app.quit(),
        exit: (code) => app.exit(code)
      });
      app.on("before-quit", (event) => shutdownController.handleBeforeQuit(event));

      app.on("window-all-closed", () => {
        if (background || process.platform !== "darwin") {
          app.quit();
        }
      });
    }
  });
}

const agentHostServiceExitCode = await runDesktopAgentHostServiceMode(process.argv);
if (agentHostServiceExitCode === null) {
  startDesktopApplication();
} else {
  app.exit(agentHostServiceExitCode);
}
