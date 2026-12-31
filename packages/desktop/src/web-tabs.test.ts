import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareWebSession, serveWebTabs, WEB_PARTITION } from "./web-tabs.js";

class Guest extends EventEmitter {
  open!: (details: { url: string; disposition: string }) => { action: string };
  setWindowOpenHandler(handler: Guest["open"]) { this.open = handler; }
  reload = vi.fn();
}
const app = Object.assign(new EventEmitter(), { send: vi.fn() });
const outside = vi.fn(async () => {});
let guest: Guest;

beforeEach(() => {
  app.removeAllListeners();
  app.send.mockReset();
  outside.mockClear();
  serveWebTabs(app as never, outside);
  guest = new Guest();
  app.emit("did-attach-webview", {}, guest);
  vi.useRealTimers();
});

const attach = (params: object, preferences: Record<string, unknown> = {}) => {
  const event = { preventDefault: vi.fn() };
  app.emit("will-attach-webview", event, preferences, { partition: WEB_PARTITION, src: "https://example.com/", ...params });
  return { refused: event.preventDefault.mock.calls.length > 0, preferences };
};
const press = () => guest.emit("before-mouse-event", {}, { type: "mouseDown" });
const open = (url: string, disposition = "foreground-tab") => guest.open({ url, disposition });

describe("a web page in the side panel", () => {
  it("gets no bridge and no Node, whatever the tag asks for", () => {
    const { refused, preferences } = attach({}, {
      preload: "/Users/dev/evil.js", nodeIntegration: true, nodeIntegrationInSubFrames: true,
      contextIsolation: false, sandbox: false, webSecurity: false, allowRunningInsecureContent: true, webviewTag: true,
    });
    expect(refused).toBe(false);
    expect(preferences).toEqual({
      nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
    });
  });

  it("is refused outside its own storage and for anything but a web address", () => {
    expect(attach({ partition: "" }).refused).toBe(true);
    expect(attach({ partition: "persist:other" }).refused).toBe(true);
    for (const src of ["file:///etc/hosts", "javascript:alert(1)", "gomsoon://x", "about:blank", "", undefined])
      expect(attach({ src }).refused).toBe(true);
  });

  it("opens a new tab for each press of the user and none for the page's own scripts", () => {
    expect(open("https://example.com/ad")).toEqual({ action: "deny" });
    expect(app.send).not.toHaveBeenCalled();
    press();
    expect(open("https://example.com/a")).toEqual({ action: "deny" });
    open("https://example.com/ad");
    expect(app.send.mock.calls).toEqual([["gomsoon:open-web-tab", "https://example.com/a"]]);
    guest.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "Enter" });
    open("https://example.com/b");
    expect(app.send).toHaveBeenLastCalledWith("gomsoon:open-web-tab", "https://example.com/b");
    expect(outside).not.toHaveBeenCalled();
  });

  it("forgets a press after a few seconds", () => {
    vi.useFakeTimers();
    press();
    vi.advanceTimersByTime(6_000);
    open("https://example.com/late");
    expect(app.send).not.toHaveBeenCalled();
  });

  it("sends a Command-click and a mail address outside, and other addresses nowhere", () => {
    press();
    open("https://example.com/a", "background-tab");
    expect(outside.mock.calls).toEqual([["https://example.com/a"]]);
    const mail = { url: "mailto:someone@example.com", preventDefault: vi.fn() };
    guest.emit("will-navigate", mail);
    expect(mail.preventDefault).toHaveBeenCalled();
    expect(outside).toHaveBeenCalledTimes(1);
    press();
    guest.emit("will-navigate", mail);
    expect(outside).toHaveBeenLastCalledWith("mailto:someone@example.com");
    for (const url of ["file:///etc/hosts", "javascript:alert(1)", "gomsoon://x"]) { press(); open(url); }
    expect(outside).toHaveBeenCalledTimes(2);
    expect(app.send).not.toHaveBeenCalled();
  });

  it("reloads itself, not the app, with Command-R", () => {
    const event = { preventDefault: vi.fn() };
    guest.emit("before-input-event", event, { type: "keyDown", key: "r", meta: true });
    expect(event.preventDefault).toHaveBeenCalled();
    expect(guest.reload).toHaveBeenCalledOnce();
    guest.emit("before-input-event", event, { type: "keyDown", key: "r" });
    guest.emit("before-input-event", event, { type: "keyDown", key: "r", meta: true, alt: true });
    expect(guest.reload).toHaveBeenCalledOnce();
  });
});

it("grants a page nothing but writing to the clipboard, and does not name the app to it", () => {
  let ask!: (contents: unknown, permission: string, done: (allowed: boolean) => void) => void;
  let check!: (contents: unknown, permission: string) => boolean;
  const setUserAgent = vi.fn();
  prepareWebSession({
    setPermissionRequestHandler: (handler: typeof ask) => { ask = handler; },
    setPermissionCheckHandler: (handler: typeof check) => { check = handler; },
    getUserAgent: () => "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) @gomsoon/desktop/0.2.0 Chrome/156.0.1.2 Electron/45.8.2 Safari/537.36",
    setUserAgent,
  } as never);
  const granted = (permission: string) => { const done = vi.fn(); ask(null, permission, done); return [done.mock.calls[0]![0], check(null, permission)]; };
  for (const permission of ["media", "geolocation", "notifications", "openExternal", "clipboard-read", "fullscreen"])
    expect(granted(permission)).toEqual([false, false]);
  expect(granted("clipboard-sanitized-write")).toEqual([true, true]);
  expect(setUserAgent).toHaveBeenCalledWith("Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.1.2 Safari/537.36");
});
