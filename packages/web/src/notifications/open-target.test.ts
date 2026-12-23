import { describe, expect, it } from "vitest";
import { subscribeNotificationTargets } from "./open-target.js";

function fakeWindow(hash: string) {
  const listeners = new Set<() => void>();
  const win = {
    location: { hash, pathname: "/", search: "" },
    history: {
      replaceState: () => {
        win.location.hash = "";
      },
    },
    addEventListener: (_: "hashchange", listener: () => void) => listeners.add(listener),
    removeEventListener: (_: "hashchange", listener: () => void) => listeners.delete(listener),
    go(next: string) {
      win.location.hash = next;
      for (const listener of listeners) listener();
    },
  };
  return win;
}

describe("opening what a notification was about", () => {
  it("opens a target present at load and later ones, the same one again too", () => {
    const win = fakeWindow("#chat=chat-0f3a");
    const opened: unknown[] = [];
    const stop = subscribeNotificationTargets(win, (target) => opened.push(target));
    win.go("#schedule=sch-00ff");
    win.go("#schedule=sch-00ff");
    stop();
    win.go("#chat=chat-late");
    expect(opened).toEqual([
      { type: "chat", chatId: "chat-0f3a" },
      { type: "schedule", scheduleId: "sch-00ff" },
      { type: "schedule", scheduleId: "sch-00ff" },
    ]);
  });

  it("leaves other fragments alone", () => {
    const win = fakeWindow("#offer=abc");
    const opened: unknown[] = [];
    subscribeNotificationTargets(win, (target) => opened.push(target));
    win.go("#chat=a b");
    expect(opened).toEqual([]);
    expect(win.location.hash).toBe("#chat=a b");
  });
});
