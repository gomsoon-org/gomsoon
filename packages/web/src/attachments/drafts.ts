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
  /** Resolves when a lost connection to the Mac is back; null while there is none to wait for. */
  reconnection?(): Promise<void> | null;
}

/** A connection that keeps dropping without taking new bytes is not worth another try. */
const MAX_DROPS_WITHOUT_PROGRESS = 3;

interface Entry {
  sessionId: string;
  source: File;
  prepared?: PreparedFile;
  abort: AbortController;
  /** The daemon may hold bytes for it. */
  started: boolean;
  /** True while staged for an unsent draft that has no daemon session yet. */
  deferred: boolean;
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

  originalImage(sessionId: string, id: string): File | undefined {
    const entry = this.entries.get(id);
    if (entry?.sessionId !== sessionId || !entry.source.type.startsWith("image/")) return;
    return entry.source;
  }

  items(sessionId: string): readonly ComposerItem[] {
    return this.lists.get(sessionId) ?? NONE;
  }

  notice(sessionId: string): string | null {
    return this.notices.get(sessionId) ?? null;
  }

  setNotice(sessionId: string, message: string | null): void {
    const prev = this.notices.get(sessionId) ?? null;
    if (prev === message) return;
    if (message === null) this.notices.delete(sessionId);
    else this.notices.set(sessionId, message);
    for (const listener of this.listeners) listener();
  }

  add(sessionId: string, files: readonly File[], options?: { deferUpload?: boolean }): void {
    const deferUpload = options?.deferUpload === true;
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
      this.entries.set(id, {
        sessionId,
        source,
        abort: new AbortController(),
        started: false,
        deferred: deferUpload,
      });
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

  /** A sent attachment already belongs to the chat. Removing its chip must leave the file there. */
  restore(sessionId: string, files: readonly ChatAttachment[]): void {
    const current = this.items(sessionId);
    const ids = new Set(current.map(item => item.id));
    const added = files.filter(file => !ids.has(file.id));
    if (!added.length) return;
    this.setList(sessionId, [
      ...current,
      ...added.map((file): ComposerItem => ({ ...file, status: "done", progress: 1 })),
    ]);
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
    if (!entry) {
      this.release(sessionId, [id]);
      return;
    }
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

  /** Uploads files staged for an unsent draft once its daemon session exists. */
  async uploadDeferred(
    fromKey: string,
    targetSessionId: string,
    ids?: readonly string[],
  ): Promise<string[]> {
    await this.idle();
    const wanted = ids ? new Set(ids) : null;
    const list = this.items(fromKey).filter((item) => !wanted || wanted.has(item.id));
    const uploadedIds: string[] = [];
    for (const item of list) {
      if (item.status === "failed") {
        throw new Error(item.error ?? `Failed to prepare ${item.name}`);
      }
      const entry = this.entries.get(item.id);
      if (!entry || !entry.deferred || !entry.prepared) {
        uploadedIds.push(item.id);
        continue;
      }
      const { name, mimeType, blob, preview } = entry.prepared;
      const targetEntry: Entry = {
        ...entry,
        sessionId: targetSessionId,
        deferred: false,
        started: true,
      };
      await this.uploadThroughDrops(item.id, targetEntry, {
        id: item.id,
        name,
        mimeType,
        blob,
        preview,
      });
      if (entry.abort.signal.aborted) {
        throw new Error("Attachment upload was cancelled");
      }
      uploadedIds.push(item.id);
    }
    return uploadedIds;
  }

  /** Moves already-uploaded draft files to a real session after an indeterminate send. */
  moveUploaded(fromKey: string, targetSessionId: string, ids: readonly string[]): void {
    if (!ids.length) return;
    const wanted = new Set(ids);
    const moved = this.items(fromKey).filter((item) => wanted.has(item.id));
    if (!moved.length) return;
    this.restore(
      targetSessionId,
      moved.map((item) => ({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
      })),
    );
    this.release(fromKey, ids);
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
      if (entry.deferred) {
        this.update(sessionId, id, { status: "done", progress: 1 });
        return;
      }
      entry.started = true;
      await this.uploadThroughDrops(id, entry, { id, name, mimeType, blob, preview });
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

  /** A phone can lose the connection while another screen, such as the file picker, is open. */
  private async uploadThroughDrops(id: string, entry: Entry, file: UploadFile): Promise<void> {
    const { sessionId, abort } = entry;
    let held = 0;
    let drops = 0;
    for (;;) {
      const upload = this.deps.upload(sessionId, file, {
        signal: abort.signal,
        onProgress: (sent, size) => {
          if (sent > held) {
            held = sent;
            drops = 0;
          }
          this.update(sessionId, id, { progress: size ? sent / size : 0 });
        },
      });
      void upload
        .catch(() => undefined)
        .then(() => {
          if (abort.signal.aborted) return this.deps.remove(sessionId, id);
        })
        .catch(() => undefined);
      try {
        await Promise.race([upload, aborted(abort.signal)]);
        return;
      } catch (err) {
        const back = abort.signal.aborted ? null : this.deps.reconnection?.();
        if (!back || drops >= MAX_DROPS_WITHOUT_PROGRESS) throw err;
        drops += 1;
        this.update(sessionId, id, { status: "waiting" });
        await Promise.race([back, aborted(abort.signal)]);
        if (abort.signal.aborted) return;
        this.update(sessionId, id, { status: "uploading" });
      }
    }
  }
}
