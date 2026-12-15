import type { BrowserWindow } from "electron";

export async function pressSmokeKey(window: BrowserWindow, code: "Enter" | "Space"): Promise<void> {
  const session = window.webContents.debugger;
  const attachedHere = !session.isAttached();
  if (attachedHere) session.attach("1.3");
  try {
    const key = code === "Enter" ? "Enter" : " ";
    const text = code === "Enter" ? "\r" : " ";
    const windowsVirtualKeyCode = code === "Enter" ? 13 : 32;
    const params = { key, code, windowsVirtualKeyCode };
    await session.sendCommand("Input.dispatchKeyEvent", { ...params, type: "keyDown", text });
    await session.sendCommand("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
  } finally {
    if (attachedHere && session.isAttached()) session.detach();
  }
}
