import { resolve } from "node:path";
import type { WebContents } from "electron";
import type { DesktopWatchRegistration } from "@planweave-ai/runtime";

export function desktopWatchBackendKey(registration: DesktopWatchRegistration): string {
  return JSON.stringify([
    resolve(registration.projectRoot),
    resolve(registration.workspaceRoot),
    registration.canvasId ?? null
  ]);
}

export function desktopWatchSubscriberKey(senderId: number, registrationId: string): string {
  return JSON.stringify([senderId, registrationId]);
}

export function createDesktopWatchSubscriber(
  registration: DesktopWatchRegistration,
  webContents: WebContents,
  stop: () => void
) {
  let detached = false;
  const retire = () => {
    if (!detached) stop();
  };
  webContents.once("destroyed", retire);
  webContents.once("did-navigate", retire);
  return {
    registration,
    webContents,
    detach() {
      if (detached) return;
      detached = true;
      webContents.removeListener("destroyed", retire);
      webContents.removeListener("did-navigate", retire);
    }
  };
}

export type DesktopWatchSubscriber = ReturnType<typeof createDesktopWatchSubscriber>;
