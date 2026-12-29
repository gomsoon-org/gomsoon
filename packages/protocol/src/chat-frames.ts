import type { ChatSessionState } from "./index.js";

type Snapshot = { type: "chat_session_updated"; session: ChatSessionState };
type Base = { serial: number; text: string };
const limit = 4 * 1024 * 1024;

// One cache per ordered connection. Keep the wire value independent of the UI's
// mutable stream, older pages and HTTP reads. An eviction costs one full frame.
class Bases {
  private entries = new Map<string, Base>();
  private size = 0;

  get(id: string) { return this.entries.get(id); }

  forget(id: string) {
    this.size -= this.entries.get(id)?.text.length ?? 0;
    this.entries.delete(id);
  }

  save(id: string, serial: number, text: string) {
    this.forget(id);
    if (text.length > limit) return;
    while (this.entries.size >= 32 || this.size + text.length > limit) {
      this.forget(this.entries.keys().next().value!);
    }
    this.entries.set(id, { serial, text });
    this.size += text.length;
  }
}

export class ChatFrameWriter extends Bases {
  private serial = 0;

  write(event: Snapshot): object {
    const { messages, ...session } = event.session;
    const id = session.sessionId;
    const serial = ++this.serial;
    const prev = this.get(id);
    const text = JSON.stringify(messages);
    this.save(id, serial, text);
    if (!prev || text.length < 256 || text.length > limit) return { ...event, serial };

    // Work on JSON so edits inside a single long reply, tools and rewinds all
    // have the same representation. The rest of the session replaces metadata.
    let start = 0, tail = 0;
    const end = Math.min(prev.text.length, text.length);
    if (prev.text === text) start = end;
    else {
      while (start < end && prev.text[start] === text[start]) start++;
      while (tail < end - start && prev.text.at(-tail - 1) === text.at(-tail - 1)) tail++;
    }
    const insert = text.slice(start, text.length - tail);
    if (JSON.stringify(insert).length + 80 >= text.length) return { ...event, serial };
    return { type: "chat_patch", session, serial, base: prev.serial, start, tail, insert };
  }
}

export class ChatFrameReader extends Bases {
  /** Null means the connection must start over with hello and an active chat read. */
  read(frame: Record<string, unknown>): Record<string, unknown> | null {
    const { type, serial, start, tail, insert } = frame;
    if (type === "chat_session_deleted" && typeof frame.sessionId === "string") this.forget(frame.sessionId);
    if (type !== "chat_patch" && type !== "chat_session_updated") return frame;
    const session = frame.session as Record<string, unknown> | undefined;
    const id = session?.sessionId;
    if (type === "chat_session_updated") {
      if (typeof id === "string" && typeof serial === "number" && Array.isArray(session?.messages)) {
        this.save(id, serial, JSON.stringify(session.messages));
      }
      return frame;
    }
    if (typeof id !== "string" || typeof serial !== "number" || typeof insert !== "string" ||
        typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 ||
        typeof tail !== "number" || !Number.isSafeInteger(tail) || tail < 0) return null;
    const prev = this.get(id);
    if (!prev || prev.serial !== frame.base || start + tail > prev.text.length ||
        start + tail + insert.length > limit) return null;
    const text = prev.text.slice(0, start) + insert + prev.text.slice(prev.text.length - tail);
    try {
      const messages: unknown = JSON.parse(text);
      if (!Array.isArray(messages)) return null;
      this.save(id, serial, text);
      return { type: "chat_session_updated", session: { ...session, messages } };
    } catch {
      return null;
    }
  }
}
