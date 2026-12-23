/** Asks macOS whether this app may show notifications, through the helper built beside it. */
import { createRequire } from "node:module";
import type { NotificationPermission } from "./notifications.js";

export function systemPermission(): () => NotificationPermission {
  let helper: { permission(): NotificationPermission } | undefined;
  try {
    helper = createRequire(import.meta.url)("./native/notification-permission.node");
  } catch (error) {
    console.warn(`[gomsoon] the notification permission cannot be read: ${String(error)}`);
  }
  return () => helper?.permission() ?? "unknown";
}
