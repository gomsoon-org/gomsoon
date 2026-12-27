import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

// Keep IPC in the isolated world. Scripted clicks must never open a local file.
window.addEventListener("click", (event) => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const path = event.target.closest(".ws-markdown button[data-local-path]")?.getAttribute("data-local-path");
  if (path) ipcRenderer.send("gomsoon:local-link", path);
});
contextBridge.exposeInMainWorld("gomsoonDesktop", {
  localLinks: true,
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
