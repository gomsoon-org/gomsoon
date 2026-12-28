/** `/api/plugins`, for the app on this computer and for paired devices. */
import { createHash } from "node:crypto";
import {
  ApplyPluginUpdateRequestSchema,
  InstallMarketplacePluginRequestSchema,
  InstallPluginRequestSchema,
  PluginRequestSchema,
  SetPluginAutoUpdateRequestSchema,
  SetPluginsEnabledRequestSchema,
  type PluginLogEntry,
} from "@gomsoon/protocol";
import { PluginError } from "./errors.js";
import type { PluginManager } from "./manager.js";

type Response = { status: number; body: unknown };
type ReadBody = (options?: { allowEmpty?: boolean }) => Promise<unknown>;

const ITEM = /^\/api\/plugins\/([a-z0-9-]+)(?:\/(enable|disable|reload|logs|update|update-check))?$/;
const APP = /^\/api\/plugins\/([a-z0-9-]+)\/app\/([0-9a-f]{64})\/(\d{1,9})$/;
const REQUEST = /^\/api\/plugins\/([a-z0-9-]+)\/requests\/([A-Za-z0-9_.:-]{1,64})$/;

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } } }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new PluginError(parsed.error.issues[0]?.message ?? "Invalid request");
  return parsed.data;
}

/** A paired device gets one relay frame of at most 1 MiB, so only the end of a long log is sent. */
const LOG_BYTES = 256 * 1024;

function newest(entries: PluginLogEntry[]): PluginLogEntry[] {
  let size = 0;
  let from = entries.length;
  while (from > 0) {
    size += Buffer.byteLength(JSON.stringify(entries[from - 1]));
    if (size > LOG_BYTES) break;
    from -= 1;
  }
  return entries.slice(from);
}

// Keep one immutable snapshot per daemon for large catalogs. A newer snapshot
// invalidates older cursors rather than mixing releases across relay frames.
const snapshots = new WeakMap<PluginManager, { hash: string; text: string }>();
const PAGE_SIZE = 128 * 1024;
function page({ hash, text }: { hash: string; text: string }, offset: number) {
  const end = offset + PAGE_SIZE;
  return { chunk: text.slice(offset, end), next: end < text.length ? hash + "/" + end : null };
}

export async function handlePluginApi(
  plugins: PluginManager,
  method: string,
  pathname: string,
  readBody: ReadBody,
): Promise<Response | null> {
  if (pathname !== "/api/plugins" && !pathname.startsWith("/api/plugins/")) return null;
  const ok = (body: unknown, status = 200): Response => ({ status, body });
  try {
    if (pathname === "/api/plugins") {
      if (method === "GET") return ok(plugins.list());
      if (method === "POST") {
        const { source, turnOn } = parse(InstallPluginRequestSchema, await readBody());
        return ok({ plugin: await plugins.install(source, turnOn) }, 201);
      }
      return null;
    }
    // Other methods fall through: a plugin may be named `enabled`.
    if (pathname === "/api/plugins/enabled" && method === "PUT") {
      const { enabled } = parse(SetPluginsEnabledRequestSchema, await readBody());
      return ok(await plugins.setEnabled(enabled));
    }
    if (pathname === "/api/plugins/marketplace" && method === "GET") {
      const catalog = await plugins.marketplace();
      const text = JSON.stringify(catalog);
      if (Buffer.byteLength(text) < 512 * 1024) {
        snapshots.delete(plugins);
        return ok(catalog);
      }
      const snapshot = { hash: createHash("sha256").update(text).digest("hex"), text };
      snapshots.set(plugins, snapshot);
      return ok(page(snapshot, 0));
    }
    const cursor = /^\/api\/plugins\/marketplace\/page\/([a-f0-9]{64})\/(\d{1,10})$/.exec(pathname);
    if (method === "GET" && cursor) {
      const snapshot = snapshots.get(plugins);
      const offset = Number(cursor[2]);
      if (!snapshot || snapshot.hash !== cursor[1] || offset >= snapshot.text.length || offset % PAGE_SIZE) {
        throw new PluginError("The marketplace changed. Refresh and try again.", 409);
      }
      return ok(page(snapshot, offset));
    }
    if (pathname === "/api/plugins/marketplace/install" && method === "POST") {
      const { id, commit, turnOn, autoUpdate } = parse(InstallMarketplacePluginRequestSchema, await readBody());
      return ok({ plugin: await plugins.installMarketplace(id, commit, turnOn, autoUpdate) }, 201);
    }
    if (pathname === "/api/plugins/marketplace/auto-update" && method === "PUT") {
      const { id, autoUpdate } = parse(SetPluginAutoUpdateRequestSchema, await readBody());
      return ok({ plugin: await plugins.setAutoUpdate(id, autoUpdate) });
    }
    // Older direct installs could already use the catalog's name.
    if (pathname === "/api/plugins/marketplace/info" && method === "GET") {
      return ok({ plugin: plugins.get("marketplace") });
    }
    const request = REQUEST.exec(pathname);
    if (request) {
      if (method !== "POST") return null;
      const { input } = parse(PluginRequestSchema, await readBody({ allowEmpty: true }) ?? {});
      try {
        return ok({ output: (await plugins.request(request[1]!, request[2]!, input)) ?? null });
      } catch (error) {
        if (error instanceof PluginError) throw error;
        // The plugin's own refusal, for its own screen.
        return ok({ error: "plugin_request_failed", message: (error as Error).message }, 422);
      }
    }
    const app = APP.exec(pathname);
    if (app) {
      return method === "GET" ? ok({ data: plugins.appSlice(app[1]!, app[2]!, Number(app[3])) }) : null;
    }
    const match = ITEM.exec(pathname);
    if (!match) return null;
    const id = match[1]!;
    switch (match[2]) {
      case undefined:
        if (method === "GET") return ok({ plugin: plugins.get(id) });
        if (method === "DELETE") {
          await plugins.remove(id);
          return ok({ removed: true });
        }
        return null;
      case "logs":
        return method === "GET" ? ok({ entries: newest(plugins.logs(id)) }) : null;
      case "update-check":
        return method === "POST" ? ok(await plugins.checkUpdate(id)) : null;
      case "update": {
        if (method !== "POST") return null;
        const { commit } = parse(ApplyPluginUpdateRequestSchema, await readBody());
        return ok({ plugin: await plugins.applyUpdate(id, commit) });
      }
      default:
        if (method !== "POST") return null;
        if (match[2] === "reload") return ok({ plugin: await plugins.reload(id) });
        return ok({ plugin: await plugins.setPluginEnabled(id, match[2] === "enable") });
    }
  } catch (error) {
    if (!(error instanceof PluginError)) throw error;
    const code = { 400: "invalid_plugin", 404: "plugin_not_found", 409: "plugin_conflict" };
    return ok({ error: code[error.statusCode], message: error.message }, error.statusCode);
  }
}
