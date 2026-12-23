import { describe, expect, it, vi } from "vitest";
import { loginItemFor, startedAtLogin } from "./login-item.js";

function fakeApp(settings: Record<string, unknown> = {}, isPackaged = true) {
  return {
    isPackaged,
    getLoginItemSettings: vi.fn(() => ({ openAtLogin: false, wasOpenedAtLogin: false, ...settings })),
    setLoginItemSettings: vi.fn(),
  } as unknown as Parameters<typeof loginItemFor>[0] & {
    setLoginItemSettings: ReturnType<typeof vi.fn>;
  };
}

describe("open at login", () => {
  it("leaves a development build and other systems alone", () => {
    const dev = fakeApp({ wasOpenedAtLogin: true }, false);
    expect(loginItemFor(dev, "darwin")).toBeUndefined();
    expect(startedAtLogin(dev, "darwin")).toBe(false);
    expect(loginItemFor(fakeApp(), "linux")).toBeUndefined();
    expect(dev.getLoginItemSettings).not.toHaveBeenCalled();
  });

  it("registers and removes the app itself", () => {
    const app = fakeApp();
    loginItemFor(app, "darwin")!.write(true);
    loginItemFor(app, "darwin")!.write(false);
    expect(app.setLoginItemSettings.mock.calls).toEqual([
      [{ openAtLogin: true }],
      [{ openAtLogin: false }],
    ]);
  });

  it("counts an item waiting for approval as on, and says so", () => {
    const app = fakeApp({ status: "requires-approval" });
    expect(loginItemFor(app, "darwin")!.read()).toEqual({ openAtLogin: true, needsApproval: true });
    expect(loginItemFor(fakeApp(), "darwin")!.read()).toEqual({
      openAtLogin: false,
      needsApproval: false,
    });
  });

  it("knows when macOS started it at login", () => {
    expect(startedAtLogin(fakeApp({ wasOpenedAtLogin: true }), "darwin")).toBe(true);
    expect(startedAtLogin(fakeApp(), "darwin")).toBe(false);
  });
});
