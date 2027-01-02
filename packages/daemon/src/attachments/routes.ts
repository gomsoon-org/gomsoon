import { AttachmentChunkRequestSchema, CreateAttachmentRequestSchema } from "@gomsoon/protocol";
import { AttachmentError, type AttachmentStore } from "./store.js";

interface AttachmentHost {
  attachments: AttachmentStore;
  getSession(sessionId: string): Promise<unknown>;
}

interface RouteResult {
  status: number;
  body: unknown;
}

const PATH_RE = /^\/api\/chat\/sessions\/([^/]+)\/attachments(?:\/([^/]+)(\/chunk|\/preview)?)?$/;

/** The reply for a refused attachment request, also used when a message names a bad file. */
export function attachmentErrorResult(err: AttachmentError): RouteResult {
  return { status: err.statusCode, body: { error: "attachment_error", message: err.message } };
}

function invalid(message: string): RouteResult {
  return { status: 400, body: { error: "invalid_attachment_request", message } };
}

/** Attachment routes, shared by local HTTP and paired devices. */
export async function handleAttachmentApi(
  method: string,
  url: URL,
  readBody: () => Promise<unknown>,
  host: AttachmentHost,
): Promise<RouteResult | null> {
  const match = PATH_RE.exec(url.pathname);
  if (!match) return null;
  const [, sessionId = "", id, action] = match;
  // Ids are plain tokens, so anything that needs decoding is rejected by the store.
  if (!(await host.getSession(sessionId))) {
    return { status: 404, body: { error: "chat_session_not_found" } };
  }
  const store = host.attachments;
  try {
    if (method === "POST" && id === undefined) {
      const parsed = CreateAttachmentRequestSchema.safeParse(await readBody());
      if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? "Invalid attachment");
      return { status: 201, body: await store.create(sessionId, parsed.data) };
    }
    if (id === undefined) return null;
    if (method === "PUT" && action === "/chunk") {
      const parsed = AttachmentChunkRequestSchema.safeParse(await readBody());
      if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? "Invalid chunk");
      const { offset, data } = parsed.data;
      return { status: 200, body: await store.append(sessionId, id, offset, data) };
    }
    if (method === "GET" && action === "/chunk") {
      const rawOffset = url.searchParams.get("offset");
      let offset = 0;
      if (rawOffset !== null && rawOffset !== "") {
        if (!/^\d+$/.test(rawOffset)) return invalid("Invalid chunk offset");
        offset = Number(rawOffset);
        if (!Number.isSafeInteger(offset)) return invalid("Invalid chunk offset");
      }
      return { status: 200, body: await store.readChunk(sessionId, id, offset) };
    }
    if (method === "GET" && action === "/preview") {
      return { status: 200, body: { preview: await store.preview(sessionId, id) } };
    }
    if (method === "GET" && action === undefined) {
      return { status: 200, body: await store.status(sessionId, id) };
    }
    if (method === "DELETE" && action === undefined) {
      return { status: 200, body: { removed: await store.remove(sessionId, id) } };
    }
    return null;
  } catch (err) {
    if (err instanceof AttachmentError) return attachmentErrorResult(err);
    throw err;
  }
}
