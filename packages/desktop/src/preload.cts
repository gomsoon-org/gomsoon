import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

// The hidden team connection window gets its own bridge and nothing of the app's.
if (process.argv.includes("--gomsoon-team-peer")) {
  contextBridge.exposeInMainWorld("gomsoonTeamPeer", {
    post: (event: unknown): void => ipcRenderer.send("gomsoon:team-peer", event),
    onCommand: (listener: (command: unknown) => void): void => {
      ipcRenderer.on("gomsoon:team-peer", (_event: IpcRendererEvent, command: unknown) => listener(command));
    },
  });
} else {
  // Keep IPC in the isolated world. Scripted clicks must never open a local file.
  window.addEventListener("click", (event) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const path = event.target.closest(".ws-markdown button[data-local-path]")?.getAttribute("data-local-path");
    if (path) ipcRenderer.send("gomsoon:local-link", path);
  });

  // The page can only ask for the update state and for the install. What gets downloaded, and from
  // where, is decided in the main process. Shared projects are the same: the main process decides
  // what each call may do, and where a file is written.
  contextBridge.exposeInMainWorld("gomsoonDesktop", {
    localLinks: true,
    pickFolder: (): Promise<string | null> => ipcRenderer.invoke("gomsoon:pick-folder"),
    notificationSound: {
      get: (): Promise<unknown> => ipcRenderer.invoke("gomsoon:notification-sound"),
      set: (enabled: boolean): Promise<void> => ipcRenderer.invoke("gomsoon:set-notification-sound", enabled),
    },
    desktopSettings: {
      get: (): Promise<unknown> => ipcRenderer.invoke("gomsoon:desktop-settings-get"),
      set: (patch: unknown): Promise<unknown> => ipcRenderer.invoke("gomsoon:desktop-settings-set", patch),
    },
    team: {
      call: (message: unknown): Promise<unknown> => ipcRenderer.invoke("gomsoon:team", message),
      onUpdate: (listener: (update: unknown) => void): (() => void) => {
        const forward = (_event: IpcRendererEvent, update: unknown) => listener(update);
        ipcRenderer.on("gomsoon:team-update", forward);
        return () => ipcRenderer.removeListener("gomsoon:team-update", forward);
      },
    },
    update: {
      getState: (): Promise<unknown> => ipcRenderer.invoke("gomsoon:update-state"),
      install: (): Promise<void> => ipcRenderer.invoke("gomsoon:update-install"),
      onState: (listener: (state: unknown) => void): (() => void) => {
        const forward = (_event: IpcRendererEvent, state: unknown) => listener(state);
        ipcRenderer.on("gomsoon:update-state", forward);
        return () => ipcRenderer.removeListener("gomsoon:update-state", forward);
      },
    },
  });
}
