/** The one runtime of the app, wired to the daemon it talks to. */
import { useSyncExternalStore } from "react";
import { fetchPluginAppSlice, fetchPlugins, getActiveRemoteHost, requestPlugin } from "../../api.js";
import { sharedRemoteClient } from "../../remote-client.js";
import { createCatalogReader } from "./catalog.js";
import { CONSENT_KEY, createPluginRuntime } from "./runtime.js";
import { ui } from "./ui.js";
import { createUseRequest } from "./useRequest.js";

const memory = new Map<string, string>();
const storage =
  typeof localStorage !== "undefined"
    ? localStorage
    : {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => void memory.set(key, value),
      };

export const pluginRuntime = createPluginRuntime({
  storage,
  host: () =>
    sharedRemoteClient.isRemoteMode() ? (getActiveRemoteHost()?.daemonPublicKey ?? "remote") : "local",
  readSlice: fetchPluginAppSlice,
  request: requestPlugin,
  ui,
  useRequest: createUseRequest({
    request: requestPlugin,
    subscribe: (listener) => pluginRuntime.subscribe(listener),
    epoch: () => pluginRuntime.snapshot().epoch,
  }),
  openUrl: (url) => void window.open(url, "_blank", "noopener,noreferrer"),
});

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => pluginRuntime.closing());
  // Another window of the app may have allowed or blocked a plugin.
  window.addEventListener("storage", (event) => {
    if (event.key === CONSENT_KEY) void pluginRuntime.refresh();
  });
}

export function usePlugins() {
  return useSyncExternalStore(pluginRuntime.subscribe, pluginRuntime.snapshot, pluginRuntime.snapshot);
}

const catalog = createCatalogReader({ fetch: fetchPlugins, apply: (list) => pluginRuntime.sync(list) });

/** Reads the catalog and makes what runs match it. */
export const syncPlugins = (): Promise<void> => catalog.read();

/** The app moved to another computer: drops the last one's plugins and reads the new one's. */
export function switchPluginHost(): void {
  catalog.forget();
  pluginRuntime.reset();
  void catalog.read();
}
