import * as path from "node:path";
import type { WebContents } from "electron";
import { app, BrowserWindow } from "electron";

import type { ApiResponsesToController } from "@/@types/response.controller.js";

import { baseUrl } from "./context.js";
import { isConversionProcessing } from "./queue.js";

let controllerWindow: BrowserWindow | undefined;
const createControllerWindow = async (): Promise<void> => {
  const window = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      additionalArguments: ["--ipc-role=controller"],
    },
  });
  controllerWindow = window;
  try {
    window.removeMenu();
    window.on("close", (e) => {
      if (isConversionProcessing()) e.preventDefault();
    });
    await window.loadURL(baseUrl);
    if (window.isDestroyed()) {
      throw new Error("メイン画面の読み込み中にウィンドウが閉じられました。");
    }
    window.show();
    if (!app.isPackaged) window.webContents.openDevTools();
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }
};
const isControllerSender = (sender: WebContents): boolean =>
  !!controllerWindow &&
  !controllerWindow.isDestroyed() &&
  controllerWindow.webContents === sender;

const sendMessageToController = (value: ApiResponsesToController): void => {
  if (!controllerWindow || controllerWindow.isDestroyed()) return;
  controllerWindow.webContents.send("response", {
    ...value,
    target: "controller",
  });
};

export { createControllerWindow, isControllerSender, sendMessageToController };
