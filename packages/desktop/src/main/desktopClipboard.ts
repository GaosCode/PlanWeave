import { clipboard } from "electron";
import { isBackgroundTest } from "./backgroundTest.js";

let backgroundText = "";

export const desktopClipboard = {
  readText(): string {
    return isBackgroundTest() ? backgroundText : clipboard.readText();
  },
  writeText(text: string): void {
    if (isBackgroundTest()) backgroundText = text;
    else clipboard.writeText(text);
  }
};
