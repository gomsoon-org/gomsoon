import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotificationSoundRow } from "./NotificationSoundRow";
import { notificationSoundStore } from "./sound";

const settled = () => new Promise((resolve) => setTimeout(resolve));

function bridge(stored: boolean) {
  const sets: boolean[] = [];
  return {
    sets,
    get: vi.fn(async (): Promise<unknown> => stored),
    set: vi.fn(async (enabled: boolean): Promise<unknown> => void sets.push(enabled)),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("notification sound", () => {
  it("reads what the app keeps once something shows it", async () => {
    const app = bridge(false);
    const store = notificationSoundStore(app);
    expect(store.available).toBe(true);
    expect(store.enabled()).toBe(true);
    const heard = vi.fn();
    store.subscribe(heard);
    store.subscribe(() => {});
    await settled();
    expect(store.enabled()).toBe(false);
    expect(heard).toHaveBeenCalledOnce();
    expect(app.get).toHaveBeenCalledOnce();
  });

  it("tells every listener of a change and hands it to the app", async () => {
    const app = bridge(true);
    const store = notificationSoundStore(app);
    const first = vi.fn();
    const second = vi.fn();
    store.subscribe(first);
    const stop = store.subscribe(second);
    await settled();
    store.setEnabled(false);
    stop();
    store.setEnabled(true);
    expect(app.sets).toEqual([false, true]);
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledOnce();
  });

  it("is not undone by a reading that arrives after a change", async () => {
    const store = notificationSoundStore(bridge(true));
    store.subscribe(() => {});
    store.setEnabled(false);
    await settled();
    expect(store.enabled()).toBe(false);
  });

  it("goes back to what the app keeps when a change cannot be saved", async () => {
    const app = bridge(false);
    const store = notificationSoundStore(app);
    store.subscribe(() => {});
    await settled();
    app.set.mockRejectedValue(new Error("disk full"));
    store.setEnabled(true);
    expect(store.enabled()).toBe(true);
    await settled();
    expect(store.enabled()).toBe(false);
  });

  it("is not there outside the desktop app", () => {
    const store = notificationSoundStore(undefined);
    store.subscribe(() => {});
    store.setEnabled(false);
    expect(store.available).toBe(false);
    expect(store.enabled()).toBe(true);
    expect(renderToStaticMarkup(<NotificationSoundRow className="row" />)).toBe("");
  });

  it("has its own switch in the desktop app", async () => {
    vi.stubGlobal("gomsoonDesktop", { notificationSound: bridge(true) });
    vi.resetModules();
    const { NotificationSoundRow: Row } = await import("./NotificationSoundRow");
    const html = renderToStaticMarkup(<Row className="row" />);
    expect(html).toContain('data-control-id="notification-sound"');
    expect(html).toMatch(/role="switch"[^>]*aria-label="Notification sound"[^>]*checked=""/);
  });
});
