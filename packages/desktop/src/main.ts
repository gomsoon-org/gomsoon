import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";
import { startDaemon, type RunningDaemon } from "@gomsoon/daemon";

const currentDir = dirname(fileURLToPath(import.meta.url));
let runningDaemon: RunningDaemon | undefined;

async function createMainWindow(): Promise<void> {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: "Gomsoon",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const devUrl = process.env["GOMSOON_WEB_DEV_URL"];
  if (devUrl) {
    await window.loadURL(devUrl);
    return;
  }

  const packagedIndex = join(process.resourcesPath, "web-dist", "index.html");
  const workspaceIndex = join(currentDir, "../../web/dist/index.html");
  const target = existsSync(packagedIndex) ? packagedIndex : workspaceIndex;
  await window.loadFile(target);
}

app.whenReady().then(async () => {
  runningDaemon = await startDaemon();
  await createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  if (runningDaemon) {
    void runningDaemon.close();
  }
});
