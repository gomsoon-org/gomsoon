/** `/api/login-item`: whether the Mac app opens at login, so that schedules run by themselves. */
import { SetLoginItemRequestSchema, type LoginItemStatus } from "@gomsoon/protocol";

/** Given by the desktop app; a daemon run on its own has nothing to register. */
export interface LoginItemHost {
  read(): { openAtLogin: boolean; needsApproval: boolean } | undefined | Promise<{ openAtLogin: boolean; needsApproval: boolean } | undefined>;
  write(openAtLogin: boolean): void | { openAtLogin: boolean; needsApproval: boolean } | undefined | Promise<void | { openAtLogin: boolean; needsApproval: boolean } | undefined>;
}

export async function loginItemStatus(host: LoginItemHost | undefined): Promise<LoginItemStatus> {
  if (!host) return { supported: false, openAtLogin: false, needsApproval: false };
  const reading = await host.read();
  if (!reading) return { supported: false, openAtLogin: false, needsApproval: false };
  return { supported: true, ...reading };
}

export async function setLoginItem(
  host: LoginItemHost | undefined,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const parsed = SetLoginItemRequestSchema.safeParse(body);
  if (!parsed.success) {
    return { status: 400, body: { error: "invalid_login_item", message: "Send openAtLogin" } };
  }
  if (!host) {
    const message = "Only the Mac app can be set to open at login";
    return { status: 409, body: { error: "login_item_unsupported", message } };
  }
  const written = await host.write(parsed.data.openAtLogin);
  if (written) return { status: 200, body: { supported: true, ...written } };
  const status = await loginItemStatus(host);
  if (!status.supported) {
    return { status: 409, body: { error: "login_item_unsupported", message: "Only the Mac app can be set to open at login" } };
  }
  return { status: 200, body: status };
}
