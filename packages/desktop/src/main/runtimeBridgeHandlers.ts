import { retryAdmissionId, withRetryAdmission } from "./autoRunRetryAdmission.js";
import { needsWorkspaceOwner } from "../shared/workspaceWritePolicy.js";
import { invokeWorkspaceCommand } from "./runtimeBridgeWorkspaceWrite.js";
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import {
  type DesktopBridgeApi,
  resolvePlanweaveHome,
  subscribeAutoRunActivityEvents,
  subscribeAutoRunEvents
} from "@planweave-ai/runtime";
import type { DesktopBridgeMainInvokeMethod } from "../shared/ipcChannels.js";
import {
  autoRunActivityChangedChannel,
  autoRunChangedChannel,
  desktopBridgeInvokeChannels,
  desktopCommandChannels
} from "../shared/ipcChannels.js";
import { handleDesktopCommand } from "./desktopCommandHandler.js";
import { runtimeBridgeHandlers } from "./runtimeBridgeHandlerRegistry.js";
import { registerRunnerRecordBridgeHandlers } from "./runnerRecordBridge.js";
import {
  assertDesktopInspectorHomeCurrent,
  isDesktopInspectorHomeCurrent
} from "./desktopInspectorHome.js";
import type { RuntimeBridgeHandlerMap } from "./runtimeBridgeHandlerTypes.js";

function registerRuntimeHandler<M extends DesktopBridgeMainInvokeMethod>(method: M): void {
  const handlers: RuntimeBridgeHandlerMap = runtimeBridgeHandlers;
  const handler = handlers[method];
  const admitted = (event: IpcMainInvokeEvent, ...args: Parameters<DesktopBridgeApi[M]>) => {
    assertDesktopInspectorHomeCurrent(event.sender);
    const invoke = () => invokeWorkspaceCommand(method, event, args, () => handler(event, ...args));
    const id = retryAdmissionId(method, args);
    return id ? withRetryAdmission(event.sender, id, invoke) : invoke();
  };
  const channel = desktopBridgeInvokeChannels[method];
  if (desktopCommandChannels.has(channel)) {
    handleDesktopCommand(channel, admitted, needsWorkspaceOwner(method));
  } else {
    ipcMain.handle(channel, admitted);
  }
}

let unsubscribeAutoRunBroadcast: (() => void) | null = null;

function registerAutoRunEventBroadcast(): void {
  if (unsubscribeAutoRunBroadcast) {
    return;
  }
  const broadcast = (channel: string, event: { planweaveHome: string }) => {
    if (event.planweaveHome !== resolvePlanweaveHome()) return;
    for (const window of BrowserWindow.getAllWindows()) {
      const { webContents } = window;
      if (!webContents.isDestroyed() && isDesktopInspectorHomeCurrent(webContents)) {
        webContents.send(channel, event);
      }
    }
  };
  const stopRunEvents = subscribeAutoRunEvents((event) => broadcast(autoRunChangedChannel, event));
  const stopActivity = subscribeAutoRunActivityEvents((event) =>
    broadcast(autoRunActivityChangedChannel, event)
  );
  unsubscribeAutoRunBroadcast = () => {
    stopRunEvents();
    stopActivity();
  };
}

export function registerRuntimeBridgeHandlers(): void {
  for (const method of Object.keys(runtimeBridgeHandlers) as DesktopBridgeMainInvokeMethod[]) {
    registerRuntimeHandler(method);
  }
  registerAutoRunEventBroadcast();
  registerRunnerRecordBridgeHandlers();
}
