import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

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
