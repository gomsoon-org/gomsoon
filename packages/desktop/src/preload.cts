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
  // The page can only ask for the update state and for the install. What gets downloaded, and from
  // where, is decided in the main process.
  contextBridge.exposeInMainWorld("gomsoonDesktop", {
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
