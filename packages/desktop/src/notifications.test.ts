import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Notification } from "@gomsoon/daemon";
import {
  macNotificationSender,
  targetFragment,
  type NotificationPermission,
  type ShownNotification,
} from "./notifications.js";

const notification: Notification = {
  id: "n-1",
  kind: "failed",
  title: "Fix the parser",
  body: "Failed",
  target: { type: "chat", chatId: "chat-0f3a-11" },
};

function setup(
  options: {
    supported?: boolean;
    permission?: NotificationPermission;
    onShow?: (shown: EventEmitter) => void;
    sound?: () => boolean;
  } = {},
) {
  const made: Array<{ title: string; body: string; silent: boolean }> = [];
  const shown: EventEmitter[] = [];
  const opened: unknown[] = [];
  const sender = macNotificationSender({
    isSupported: () => options.supported ?? true,
    permission: () => options.permission ?? "allowed",
    sound: options.sound ?? (() => true),
    create: (content) => {
      made.push(content);
      const emitter = new EventEmitter() as EventEmitter & ShownNotification;
      emitter.show = () => (options.onShow ?? ((n) => n.emit("show")))(emitter);
      shown.push(emitter);
      return emitter;
    },
    open: (target) => opened.push(target),
  });
  return { sender, made, shown, opened };
}

afterEach(() => vi.useRealTimers());

describe("Mac notifications", () => {
  it("shows the title and body, and opens the target when clicked", async () => {
    const h = setup();
    await expect(h.sender.send(notification)).resolves.toEqual({ sent: true });
    expect(h.made).toEqual([{ title: "Fix the parser", body: "Failed", silent: false }]);
    expect(h.opened).toEqual([]);
    h.shown[0]!.emit("click");
    expect(h.opened).toEqual([notification.target]);
  });

  it("is silent while the sound is off, asking again for every notification", async () => {
    let sound = false;
    const h = setup({ sound: () => sound });
    await h.sender.send(notification);
    sound = true;
    await h.sender.send(notification);
    expect(h.made.map((content) => content.silent)).toEqual([true, false]);
  });

  it("brings the app forward for a notification about nothing in particular", async () => {
    const h = setup();
    await h.sender.send({ id: "n-2", kind: "test", title: "Gomsoon", body: "Notifications work." });
    h.shown[0]!.emit("click");
    expect(h.opened).toEqual([undefined]);
  });

  it("says when a notification was opened, so that phones do not ring for it", async () => {
    const h = setup();
    const opened = vi.fn();
    await h.sender.send(notification, opened);
    expect(opened).not.toHaveBeenCalled();
    h.shown[0]!.emit("click");
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("does not claim to have sent what macOS does not take", async () => {
    const unsupported = setup({ supported: false });
    await expect(unsupported.sender.send(notification)).resolves.toEqual({
      sent: false,
      reason: "Notifications are not available on this computer",
    });
    expect(unsupported.made).toEqual([]);

    const refused = setup({ onShow: (n) => n.emit("failed", {}, "not allowed") });
    await expect(refused.sender.send(notification)).resolves.toEqual({
      sent: false,
      reason: "The system refused the notification: not allowed",
    });

    vi.useFakeTimers();
    const silent = setup({ onShow: () => undefined });
    const result = silent.sender.send(notification);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toEqual({
      sent: false,
      reason: "The system did not confirm the notification",
    });
  });

  it("says it was not sent when the user has not allowed notifications", async () => {
    // macOS takes the request without an error and then shows nothing.
    const denied = setup({ permission: "denied" });
    await expect(denied.sender.send(notification)).resolves.toEqual({
      sent: false,
      reason: "Notifications are not allowed for Gomsoon in System Settings",
    });
    expect(denied.made).toEqual([]);

    // Showing one is what makes macOS ask; it appears only if the user then allows it.
    const asking = setup({ permission: "not_determined" });
    await expect(asking.sender.send(notification)).resolves.toEqual({
      sent: false,
      reason:
        "macOS has not yet allowed Gomsoon to send notifications; this one appears only if the user allows it",
    });
    expect(asking.made).toHaveLength(1);
    asking.shown[0]!.emit("click");
    expect(asking.opened).toEqual([notification.target]);

    const unread = setup({ permission: "unknown" });
    await expect(unread.sender.send(notification)).resolves.toEqual({
      sent: false,
      reason: "Could not confirm that macOS allows notifications",
    });
  });

  it("turns a target into a page fragment, and refuses an ID that is not one", () => {
    expect(targetFragment({ type: "chat", chatId: "chat-0f3a-11" })).toBe("#chat=chat-0f3a-11");
    expect(targetFragment({ type: "schedule", scheduleId: "sch-00ff11aa" })).toBe(
      "#schedule=sch-00ff11aa",
    );
    expect(targetFragment({ type: "chat", chatId: "x';alert(1)//" })).toBeUndefined();
  });
});

it("opens an approval without also opening the main window", async () => {
  const h = setup();
  const review = vi.fn();
  await h.sender.send({ ...notification, target: undefined }, undefined, review);
  expect(review).not.toHaveBeenCalled();
  h.shown[0]!.emit("click");
  expect(review).toHaveBeenCalledOnce();
  expect(h.opened).toEqual([]);
});

it("routes a local session to a separate window while the main window is remote", async () => {
  const { notificationWindow } = await import("./notifications.js");
  const main = { name: "remote" };
  const local = { name: "local" };
  const create = vi.fn(() => local);
  expect(await notificationWindow(main, async () => true, create)).toBe(local);
  expect(await notificationWindow(main, async () => false, create)).toBe(main);
  expect(create).toHaveBeenCalledOnce();
});
