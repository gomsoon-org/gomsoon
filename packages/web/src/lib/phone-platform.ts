import { Capacitor } from "@capacitor/core";

export function hasAndroidPlugin(name: "App" | "Push" | "AppUpdate" | "ClipboardImage" | "ShareInbox"): boolean {
  return Capacitor.getPlatform() === "android" && Capacitor.isPluginAvailable(name);
}

export function pairingDeviceName(fallback: string): string {
  const platform = Capacitor.getPlatform();
  if (platform === "ios") return "iPhone";
  if (platform === "android" || /Android/i.test(globalThis.navigator?.userAgent ?? "")) {
    return "Android Phone";
  }
  return fallback;
}
