import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { notificationSound, serveNotificationSound } from "./notification-sound.js";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "gomsoon-sound-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const file = () => join(folder, "notification-sound.json");

describe("notification sound preference", () => {
  it("is on until it is turned off, and stays so after a restart", () => {
    const sound = notificationSound(file());
    expect(sound.enabled()).toBe(true);
    sound.setEnabled(false);
    expect(sound.enabled()).toBe(false);
    expect(notificationSound(file()).enabled()).toBe(false);
    sound.setEnabled(true);
    expect(notificationSound(file()).enabled()).toBe(true);
  });

  it("creates the folder it is kept in", () => {
    const nested = join(folder, "not-yet", "notification-sound.json");
    notificationSound(nested).setEnabled(false);
    expect(notificationSound(nested).enabled()).toBe(false);
  });

  it.each(["{", "null", '{"enabled":"no"}'])("is on when the file says %s", (text) => {
    writeFileSync(file(), text);
    expect(notificationSound(file()).enabled()).toBe(true);
  });

  it("keeps the old value when the new one cannot be written", () => {
    writeFileSync(file(), "a file, not a folder");
    const sound = notificationSound(join(file(), "inside.json"));
    expect(() => sound.setEnabled(false)).toThrow();
    expect(sound.enabled()).toBe(true);
  });
});

describe("notification sound over the page bridge", () => {
  const appOrigin = "http://127.0.0.1:4100";

  function page(shown = appOrigin) {
    const handlers = new Map<string, (event: unknown, value?: unknown) => unknown>();
    const mainFrame = { url: `${shown}/` };
    const contents = {
      mainFrame,
      ipc: {
        handle: (channel: string, handler: (event: unknown, value?: unknown) => unknown) =>
          void handlers.set(channel, handler),
      },
    };
    serveNotificationSound(
      contents as unknown as Parameters<typeof serveNotificationSound>[0],
      appOrigin,
      notificationSound(file()),
    );
    return {
      get: (senderFrame: unknown = mainFrame) =>
        handlers.get("gomsoon:notification-sound")!({ senderFrame }),
      set: (value: unknown, senderFrame: unknown = mainFrame) =>
        handlers.get("gomsoon:set-notification-sound")!({ senderFrame }, value),
    };
  }

  it("reads and changes the preference for the app's own page", () => {
    const p = page();
    expect(p.get()).toBe(true);
    p.set(false);
    expect(p.get()).toBe(false);
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ enabled: false });
  });

  it("refuses another frame, another page and a value that is not on or off", () => {
    const p = page();
    for (const frame of [null, { url: `${appOrigin}/inner` }]) {
      expect(() => p.set(false, frame)).toThrow();
      expect(() => p.get(frame)).toThrow();
    }
    expect(() => p.set("off")).toThrow();
    expect(() => page("https://elsewhere.example").set(false)).toThrow();
    expect(p.get()).toBe(true);
  });
});
