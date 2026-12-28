import { App as CapacitorApp } from "@capacitor/app";
import { parsePairingUri } from "@gomsoon/protocol";

export function extractPairingOfferUri(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !rawUrl.includes("#offer=")) return null;
  try {
    // Validate offer payload before accepting
    parsePairingUri(rawUrl);
    return rawUrl.trim();
  } catch {
    return null;
  }
}

const USED_LINKS_KEY = "gomsoon.usedPairingInvites";

function usedInvites(): string[] {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(USED_LINKS_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((value) => typeof value === "string") : [];
  } catch {
    return [];
  }
}

/** Remembers that a link has paired. Its invite works once, so offering it again could only fail. */
export function markPairingLinkUsed(uri: string): void {
  try {
    const { inviteToken } = parsePairingUri(uri);
    globalThis.localStorage?.setItem(USED_LINKS_KEY, JSON.stringify([...usedInvites(), inviteToken].slice(-10)));
  } catch {
    // Without storage the link is offered again, which the daemon refuses.
  }
}

export function subscribePairingDeepLinks(
  onOfferUri: (uri: string) => void,
  onMarketPlugin?: (id: string) => void,
): () => void {
  let disposed = false;
  let lastDeliveredUri: string | null = null;
  let lastDeliveredAt = 0;

  const deliver = (rawUrl: string | null | undefined, clearBrowserHash = false) => {
    if (disposed) return;
    // Electron forwards only an id via the local page fragment. Native intents
    // must match the entire scheme. No URL can supply a source or approve setup.
    const pluginId = clearBrowserHash
      ? /^#plugin=([a-z0-9][a-z0-9-]{0,63})$/.exec(window.location.hash)?.[1]
      : /^gomsoon:\/\/plugin\/([a-z0-9][a-z0-9-]{0,63})$/.exec(rawUrl ?? "")?.[1];
    if (pluginId && onMarketPlugin) {
      if (clearBrowserHash) window.history.replaceState({}, "", window.location.pathname + window.location.search);
      const now = Date.now();
      if (lastDeliveredUri === pluginId && now - lastDeliveredAt < 1500) return;
      lastDeliveredUri = pluginId;
      lastDeliveredAt = now;
      onMarketPlugin(pluginId);
      return;
    }
    const valid = extractPairingOfferUri(rawUrl);
    if (!valid) return;
    // Android hands the launch link over again each time it restarts the app, such as after an update.
    if (usedInvites().includes(parsePairingUri(valid).inviteToken)) return;
    const now = Date.now();
    // Deduplicate only simultaneous launch + listener delivery, never permanently block retries
    if (valid === lastDeliveredUri && now - lastDeliveredAt < 1500) return;
    lastDeliveredUri = valid;
    lastDeliveredAt = now;
    if (clearBrowserHash && typeof window !== "undefined" && window.location.hash.includes("offer=")) {
      const cleanUrl = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState({}, "", cleanUrl);
    }
    onOfferUri(valid);
  };

  // 1) Browser / WebView URL fragment (#offer=...)
  const onHashChange = () => {
    if (typeof window !== "undefined") {
      deliver(window.location.href, true);
    }
  };
  if (typeof window !== "undefined") {
    deliver(window.location.href, true);
    window.addEventListener("hashchange", onHashChange);
  }

  // 2) Capacitor Android / native deep-link intent (gomsoon://pair#offer=...)
  let removeCapListener: (() => void) | null = null;
  void Promise.resolve()
    .then(async () => {
      const launch = await CapacitorApp.getLaunchUrl().catch(() => undefined);
      if (launch?.url) {
        deliver(launch.url, false);
      }
      const handle = await CapacitorApp.addListener("appUrlOpen", (event) => {
        deliver(event.url, false);
      });
      if (disposed) {
        await handle.remove();
      } else {
        removeCapListener = () => {
          void handle.remove();
        };
      }
    })
    .catch(() => {
      // Running in plain web/Electron where Capacitor App plugin is absent
    });

  return () => {
    disposed = true;
    if (typeof window !== "undefined") {
      window.removeEventListener("hashchange", onHashChange);
    }
    removeCapListener?.();
  };
}
