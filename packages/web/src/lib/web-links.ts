/** Web links, which the desktop app can open in its side panel instead of in the default browser. */
interface WebTabs {
  /** Calls back for each new tab that a page in the panel asks for. */
  onOpen(listener: (url: unknown) => void): () => void;
}
/** Null outside the desktop app, which alone can show web pages. */
export const webTabs = () =>
  (globalThis as { gomsoonDesktop?: { webTabs?: WebTabs } }).gomsoonDesktop?.webTabs ?? null;

export function isWebAddress(url: unknown): url is string {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
  try { return new URL(url).host !== ""; } catch { return false; }
}
export const openOutside = (url: string) => void window.open(url, "_blank", "noopener,noreferrer");

const KEY = "gomsoon.webLinks";
/** Whether a plain click on a web link stays in the app. */
export function linksInApp(): boolean {
  try { return localStorage.getItem(KEY) !== "browser"; } catch { return true; }
}
export function setLinksInApp(inApp: boolean) {
  try { localStorage.setItem(KEY, inApp ? "app" : "browser"); } catch { /* Storage may be disabled. */ }
}

/** The web address someone typed, or null when it is none. */
export function toAddress(text: string): string | null {
  const typed = text.trim();
  // A colon before a number names a port. Before anything else it ends a scheme.
  if (!typed || /\s/.test(typed)) return null;
  if (isWebAddress(typed)) return new URL(typed).href;
  if (/^[a-z][a-z\d+.-]*:(?!\d)/i.test(typed)) return null;
  const local = /^(localhost|[\d.]+|\[[\da-f:]+\])([:/?#]|$)/i.test(typed);
  try {
    const url = new URL((local ? "http://" : "https://") + typed);
    return local || url.hostname.includes(".") ? url.href : null;
  } catch {
    return null;
  }
}
