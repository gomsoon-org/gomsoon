/** `/api/login-item`: whether the Mac app opens at login, so that schedules run by themselves. */
import { SetLoginItemRequestSchema, type LoginItemStatus } from "@gomsoon/protocol";

/** Given by the desktop app; a daemon run on its own has nothing to register. */
export interface LoginItemHost {
  read(): { openAtLogin: boolean; needsApproval: boolean };
  write(openAtLogin: boolean): void;
}

export function loginItemStatus(host: LoginItemHost | undefined): LoginItemStatus {
  if (!host) return { supported: false, openAtLogin: false, needsApproval: false };
  return { supported: true, ...host.read() };
}

export function setLoginItem(
  host: LoginItemHost | undefined,
  body: unknown,
): { status: number; body: unknown } {
  const parsed = SetLoginItemRequestSchema.safeParse(body);
  if (!parsed.success) {
    return { status: 400, body: { error: "invalid_login_item", message: "Send openAtLogin" } };
  }
  if (!host) {
    const message = "Only the Mac app can be set to open at login";
    return { status: 409, body: { error: "login_item_unsupported", message } };
  }
  host.write(parsed.data.openAtLogin);
  return { status: 200, body: loginItemStatus(host) };
}
