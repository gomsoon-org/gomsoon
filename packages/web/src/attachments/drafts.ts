import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type ChatAttachment,
} from "@gomsoon/protocol";
import type { PreparedFile } from "./prepare";
import type { UploadFile, UploadOptions } from "./upload";

export interface ComposerItem {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  status: "waiting" | "uploading" | "failed" | "done";
  /** Share of the bytes the Mac holds, from 0 to 1. */
  progress: number;
  preview?: string;
  error?: string;
}

export interface DraftDeps {
  newId(): string;
  prepare(file: File): Promise<PreparedFile>;
  upload(sessionId: string, file: UploadFile, options: UploadOptions): Promise<ChatAttachment>;
  remove(sessionId: string, id: string): Promise<unknown>;
}

interface Entry {
  sessionId: string;
  source: File;
  prepared?: PreparedFile;
  abort: AbortController;
  /** The daemon may hold bytes for it. */
  started: boolean;
}

const NONE: readonly ComposerItem[] = [];

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

/**
 * Files picked for the next message of each chat. They stay while the user switches chats, and
 * upload one at a time so a phone never holds many large photos in memory.
 */
export class AttachmentDrafts {
  private readonly lists = new Map<string, readonly ComposerItem[]>();
  private readonly notices = new Map<string, string>();
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: DraftDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  items(sessionId: string): readonly ComposerItem[] {
    return this.lists.get(sessionId) ?? NONE;
  }

  notice(sessionId: string): string | null {
    return this.notices.get(sessionId) ?? null;
  }

  add(sessionId: string, files: readonly File[]): void {
    const room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - this.items(sessionId).length);
    if (files.length > room) {
      this.notices.set(
        sessionId,
        `Added ${room} of ${files.length}. A message holds up to ${MAX_ATTACHMENTS_PER_MESSAGE} files.`,
      );
    } else {
      this.notices.delete(sessionId);
    }
    const added = files.slice(0, room).map((source): ComposerItem => {
      const id = this.deps.newId();
      this.entries.set(id, { sessionId, source, abort: new AbortController(), started: false });
      return {
        id,
        name: source.name || "file",
        mimeType: source.type || "application/octet-stream",
        size: source.size,
        status: "waiting",
        progress: 0,
      };
    });
    this.setList(sessionId, [...this.items(sessionId), ...added]);
    for (const item of added) this.enqueue(item.id);
  }

  retry(sessionId: string, id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.abort = new AbortController();
    this.update(sessionId, id, { status: "waiting", error: undefined });
    this.enqueue(id);
  }

  remove(sessionId: string, id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.abort.abort();
    // A request still on its way may create the file after this; the upload removes it again
    // when that request ends.
    if (entry.started) void this.deps.remove(sessionId, id).catch(() => undefined);
    this.drop(sessionId, new Set([id]));
  }

  /** Forgets files that went out with a message; the Mac keeps them. */
  release(sessionId: string, ids: Iterable<string>): void {
    this.drop(sessionId, new Set(ids));
  }

  /** Resolves when nothing is left to upload. */
  async idle(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.queue;
      await seen;
    } while (seen !== this.queue);
  }

  private drop(sessionId: string, ids: ReadonlySet<string>): void {
    const list = this.items(sessionId);
    const kept = list.filter((item) => !ids.has(item.id));
    if (kept.length === list.length) return;
    for (const id of ids) this.entries.delete(id);
    this.notices.delete(sessionId);
    this.setList(sessionId, kept);
  }

  private setList(sessionId: string, list: readonly ComposerItem[]): void {
    this.lists.set(sessionId, list);
    for (const listener of this.listeners) listener();
  }

  private update(sessionId: string, id: string, patch: Partial<ComposerItem>): void {
    const list = this.items(sessionId);
    if (!list.some((item) => item.id === id)) return;
    this.setList(
      sessionId,
      list.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  }

  private enqueue(id: string): void {
    this.queue = this.queue.then(() => this.run(id));
  }

  private async run(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    const { sessionId, abort } = entry;
    try {
      this.update(sessionId, id, { status: "uploading" });
      // A removed file stops holding up the queue at once, even if its decoding or upload hangs.
      entry.prepared ??=
        (await Promise.race([this.deps.prepare(entry.source), aborted(abort.signal)])) || undefined;
      if (abort.signal.aborted || !entry.prepared) return;
      const { name, mimeType, blob, preview } = entry.prepared;
      this.update(sessionId, id, { name, mimeType, size: blob.size, preview });
      if (blob.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`Larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
      }
      entry.started = true;
      const upload = this.deps.upload(
        sessionId,
        { id, name, mimeType, blob, preview },
        {
          signal: abort.signal,
          onProgress: (sent, size) =>
            this.update(sessionId, id, { progress: size ? sent / size : 0 }),
        },
      );
      void upload
        .catch(() => undefined)
        .then(() => {
          if (abort.signal.aborted) return this.deps.remove(sessionId, id);
        })
        .catch(() => undefined);
      await Promise.race([upload, aborted(abort.signal)]);
      if (abort.signal.aborted) return;
      this.update(sessionId, id, { status: "done", progress: 1 });
    } catch (err) {
      if (abort.signal.aborted) return;
      this.update(sessionId, id, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
