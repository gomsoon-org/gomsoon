import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { useEffect, useSyncExternalStore } from "react";
import { hasAndroidPlugin } from "../lib/phone-platform";
import { deviceStorage } from "../lib/prompt-drafts";
import { ShareReview, type KeptShare, type ReviewState } from "./review";

interface SharePlugin {
  list(): Promise<{ shares: KeptShare[] }>;
  remove(photo: { id: string; index: number }): Promise<void>;
  clear(shares: { ids: string[] }): Promise<void>;
  /** The app came to the front, perhaps with something new. */
  addListener(event: "shared", listener: () => void): Promise<PluginListenerHandle>;
}

const plugin = registerPlugin<SharePlugin>("ShareInbox");

/** The app's own address for a file that Android kept. */
export const photoUrl = (path: string): string => Capacitor.convertFileSrc(path);

export const shareReview = new ShareReview({
  inbox: {
    list: async () => (await plugin.list()).shares,
    remove: (id, index) => plugin.remove({ id, index }),
    clear: (ids) => plugin.clear({ ids }),
  },
  read: async (path) => {
    const response = await fetch(photoUrl(path));
    if (!response.ok) throw new Error("A photo could not be read. Share it again.");
    return response.blob();
  },
  storage: deviceStorage(),
});

/** What waits on the share screen; null when nothing does, and on every device but an Android phone. */
export function useShareReview(): ReviewState | null {
  useEffect(() => {
    if (!hasAndroidPlugin("ShareInbox")) return;
    const look = () => void shareReview.refresh().catch(() => undefined);
    const listening = plugin.addListener("shared", look);
    look();
    return () => void listening.then((handle) => handle.remove());
  }, []);
  return useSyncExternalStore(shareReview.subscribe, shareReview.snapshot, shareReview.snapshot);
}
