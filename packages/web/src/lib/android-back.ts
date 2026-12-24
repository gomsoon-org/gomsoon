import { App as CapacitorApp } from "@capacitor/app";
import { backStack } from "./back-stack";

/** Android's back button closes what is open, and leaves the app running when nothing is. */
export function listenForAndroidBack(): void {
  void CapacitorApp.addListener("backButton", () => {
    if (!backStack.back()) void CapacitorApp.minimizeApp();
  }).catch(() => undefined);
}
