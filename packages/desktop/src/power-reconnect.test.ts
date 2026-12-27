import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { attachPowerMonitorReconnect } from "./power-reconnect.js";

describe("attachPowerMonitorReconnect", () => {
  it("triggers immediate relay reconnect on macOS resume and unlock-screen with debounce and clean disposal", () => {
    const emitter = new EventEmitter();
    let now = 10_000;
    const reconnectRelayNow = vi.fn();

    const detach = attachPowerMonitorReconnect(emitter, { reconnectRelayNow }, {
      debounceMs: 500,
      now: () => now,
    });

    emitter.emit("resume");
    expect(reconnectRelayNow).toHaveBeenCalledTimes(1);

    // Immediate unlock-screen right after resume is debounced
    now += 100;
    emitter.emit("unlock-screen");
    expect(reconnectRelayNow).toHaveBeenCalledTimes(1);

    // Later unlock-screen triggers reconnect again
    now += 600;
    emitter.emit("unlock-screen");
    expect(reconnectRelayNow).toHaveBeenCalledTimes(2);

    detach();
    now += 2000;
    emitter.emit("resume");
    expect(reconnectRelayNow).toHaveBeenCalledTimes(2);
  });

  it("runs the other wake work together with the relay reconnect, under the same debounce", () => {
    const emitter = new EventEmitter();
    let now = 10_000;
    const reconnectRelayNow = vi.fn();
    const onWake = vi.fn();
    attachPowerMonitorReconnect(emitter, { reconnectRelayNow }, { debounceMs: 500, now: () => now, onWake });

    emitter.emit("resume");
    now += 100;
    emitter.emit("unlock-screen");

    expect(reconnectRelayNow).toHaveBeenCalledTimes(1);
    expect(onWake).toHaveBeenCalledTimes(1);
  });
});
