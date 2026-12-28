import { basename } from "node:path";
import type { DesktopBridgeClient } from "@gomsoon/daemon";
import type { SharedReply } from "@gomsoon/daemon/dist/shared-projects/wiring.js";

/** Only the system dialog can supply a local path, separate from the page's request. */
export async function callShared(
  shared: Pick<DesktopBridgeClient["shared"], "handle">,
  message: unknown,
  chooseSave: (name: string) => Promise<string | undefined>,
): Promise<SharedReply> {
  try {
    if (!message || typeof message !== "object") return { ok: false, code: "invalid" };
    const { savePath: _, ...request } = message as Record<string, unknown>;
    const { op, share, kind, body, name } = request;
    if (op !== "save" && op !== "owner.save") return await shared.handle(request);
    if (
      typeof share !== "string" || !share ||
      (kind !== "download" && kind !== "attachment" && kind !== "heldFile") ||
      !body || typeof body !== "object" || Array.isArray(body)
    ) return { ok: false, code: "invalid" };

    const source = kind === "attachment" ? name : (body as Record<string, unknown>).path;
    const suggested = typeof source === "string" ? basename(source) : "";
    const chosen = await chooseSave(/^\.{0,2}$/.test(suggested) ? "file" : suggested);
    if (!chosen) return { ok: true, value: { saved: false } };
    return await shared.handle(request, chosen);
  } catch {
    return { ok: false, code: "failed" };
  }
}
