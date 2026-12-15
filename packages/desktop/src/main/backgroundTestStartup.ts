import { app } from "electron";
import { configureBackgroundTest, isBackgroundTest } from "./backgroundTest.js";

export const background = isBackgroundTest();

if (background) {
  process.on("uncaughtException", (error) => {
    console.error(error);
    app.exit(1);
  });
  configureBackgroundTest();
}
