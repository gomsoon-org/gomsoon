import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

// Keep IPC in the isolated world. Scripted clicks must never open or show a local file.
window.addEventListener("click", (event) => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const button = event.target.closest(":is(.ws-markdown, .reply-address, .link-menu) button");
  // A Command-click takes a file that opens in the app to its own program.
  const path = button?.getAttribute("data-local-path") ?? (event.metaKey ? button?.getAttribute("data-outside-path") : null);
  if (path) ipcRenderer.send("gomsoon:local-link", path);
  const reveal = button?.getAttribute("data-reveal-path");
  if (reveal) ipcRenderer.send("gomsoon:reveal-link", reveal);
});

// The page can only ask for the update state and for the install. What gets downloaded, and from
// where, is decided in the main process. Only its save dialog can choose a shared file's destination.
let review: ((target: unknown) => void) | undefined;
let pendingReview: unknown;
ipcRenderer.on("gomsoon:review", (_event, target: unknown) => {
  if (review) review(target);
  else pendingReview = target;
});

let openRemote: ((target: unknown) => void) | undefined;
let pendingRemote: unknown;
ipcRenderer.on("gomsoon:open-remote", (_event, target: unknown) => {
  if (openRemote) openRemote(target);
  else pendingRemote = target;
});

contextBridge.exposeInMainWorld("gomsoonDesktop", {
  remoteAlert: (message: unknown) => ipcRenderer.invoke("gomsoon:remote-alert", message),
  onRemoteTarget: (listener: (target: unknown) => void) => {
    openRemote = listener;
    if (pendingRemote) {
      listener(pendingRemote);
      pendingRemote = undefined;
    }
    return () => { if (openRemote === listener) openRemote = undefined; };
  },
  localLinks: true,
  webTabs: {
    onOpen: (listener: (url: unknown) => void): (() => void) => {
      const forward = (_event: IpcRendererEvent, url: unknown) => listener(url);
      ipcRenderer.on("gomsoon:open-web-tab", forward);
      return () => ipcRenderer.removeListener("gomsoon:open-web-tab", forward);
    },
  },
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
    onReview: (listener: (target: unknown) => void) => {
      review = listener;
      if (pendingReview) {
        listener(pendingReview);
        pendingReview = undefined;
      }
      return () => { if (review === listener) review = undefined; };
    },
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
