import { hasAndroidPlugin, pairingDeviceName } from "./phone-platform";
import { afterEach, expect, it, vi } from "vitest";
import { Capacitor } from "@capacitor/core";
import { startAppUpdates } from "./app-update";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("never polls for APKs on a native iPhone", () => {
  vi.useFakeTimers();
  vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  vi.stubGlobal("Capacitor", Capacitor);
  expect(startAppUpdates()).toBeNull();
});

it.each(["App", "Push", "AppUpdate", "ClipboardImage", "ShareInbox"] as const)("limits %s integration to supported Android devices", (name) => {
  const platform = vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
  const available = vi.spyOn(Capacitor, "isPluginAvailable").mockReturnValue(true);
  expect(hasAndroidPlugin(name)).toBe(false);
  expect(pairingDeviceName("Gomsoon Client")).toBe("iPhone");
  platform.mockReturnValue("android");
  expect(pairingDeviceName("Gomsoon Browser")).toBe("Android Phone");
  expect(hasAndroidPlugin(name)).toBe(true);
  available.mockReturnValue(false);
  expect(hasAndroidPlugin(name)).toBe(false);
});
