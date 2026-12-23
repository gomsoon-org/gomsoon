import type { App } from "electron";
import type { LoginItemHost } from "@gomsoon/daemon";

type LoginItemApp = Pick<App, "isPackaged" | "getLoginItemSettings" | "setLoginItemSettings">;

/** Nothing on a development build, which would register the bare Electron binary. */
export function loginItemFor(
  app: LoginItemApp,
  platform: NodeJS.Platform = process.platform,
): LoginItemHost | undefined {
  if (!app.isPackaged || platform !== "darwin") return undefined;
  return {
    read() {
      const settings = app.getLoginItemSettings();
      // macOS holds a new item back until the user allows it in System Settings.
      const needsApproval = settings.status === "requires-approval";
      return { openAtLogin: settings.openAtLogin || needsApproval, needsApproval };
    },
    write(openAtLogin) {
      app.setLoginItemSettings({ openAtLogin });
    },
  };
}

/** A start at login opens no window; the Dock icon opens one. */
export function startedAtLogin(
  app: LoginItemApp,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!app.isPackaged || platform !== "darwin") return false;
  return app.getLoginItemSettings().wasOpenedAtLogin;
}
