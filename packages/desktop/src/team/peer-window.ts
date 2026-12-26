/**
 * The hidden window that does the WebRTC, and how the main process talks to it.
 * It loads one local page and nothing remote.
 */
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BrowserWindow, ipcMain, type IpcMainEvent } from "electron";
import type { PeerCommand, PeerEngine, PeerEvent } from "./transport.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const CHANNEL = "gomsoon:team-peer";

async function openWindow(onGone: () => void): Promise<PeerEngine> {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Timers in a window nobody sees must keep running.
      backgroundThrottling: false,
      partition: "team-peer",
      preload: join(currentDir, "../preload.cjs"),
      additionalArguments: ["--gomsoon-team-peer"],
    },
  });
  const page = pathToFileURL(join(currentDir, "peer.html")).href;
  const { webContents } = window;
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.on("will-navigate", (event) => event.preventDefault());
  webContents.session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));

  const listeners = new Set<(event: PeerEvent) => void>();
  /** Connections the page holds, to be told of if it goes away. */
  const open = new Set<string>();
  const tell = (event: PeerEvent) => {
    if (event.ev === "closed") open.delete(event.id);
    for (const listener of [...listeners]) listener(event);
  };
  const hear = (event: IpcMainEvent, message: PeerEvent) => {
    if (event.sender === webContents && event.senderFrame?.url === page) tell(message);
  };
  ipcMain.on(CHANNEL, hear);
  let gone = false;
  const lose = () => {
    if (gone) return;
    gone = true;
    ipcMain.off(CHANNEL, hear);
    onGone();
    for (const id of [...open]) tell({ ev: "closed", id });
    if (!window.isDestroyed()) window.destroy();
  };
  window.on("closed", lose);
  webContents.on("render-process-gone", lose);
  await window.loadFile(join(currentDir, "peer.html")).catch((error: unknown) => {
    lose();
    throw error;
  });

  return {
    send: (command: PeerCommand) => {
      if (gone) return;
      if (command.op === "open") open.add(command.id);
      webContents.send(CHANNEL, command);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** One window, opened when a connection first needs it and again if it was lost. */
export function peerWindow(): () => Promise<PeerEngine> {
  let engine: Promise<PeerEngine> | undefined;
  const forget = () => { engine = undefined; };
  return () => (engine ??= openWindow(forget).catch((error: unknown) => {
    forget();
    throw error;
  }));
}
