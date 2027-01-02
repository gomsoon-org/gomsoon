import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AttachmentChunkResponse,
  AttachmentStatus,
  ChatAttachment,
  CreateAttachmentRequest,
} from "@gomsoon/protocol";
import { ATTACHMENT_CHUNK_BYTES, AttachmentIdSchema } from "@gomsoon/protocol";
import { isEnoentError, writePrivateJsonAtomic } from "../relay/private-files.js";

export type NativeImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface StoredAttachment extends ChatAttachment {
  path: string;
  /** Set when the bytes are an image that providers read directly. */
  imageType: NativeImageType | null;
}

export class AttachmentError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "AttachmentError";
  }
}

interface Meta {
  attachment: ChatAttachment;
  /** A saved message shows it, so the composer cannot remove it. */
  sent: boolean;
}

// Uploaded names never start with a dot, so these cannot collide with one.
const META_FILE = ".meta.json";
const PART_FILE = ".part";
const PREVIEW_FILE = ".preview";
const UNSENT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_NAME_BYTES = 200;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

/** A single plain file name: no folders, control characters or leading dot. */
export function safeFileName(raw: string): string {
  const base = raw.normalize("NFC").split(/[/\\]/).at(-1) ?? "";
  const clean = base
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "")
    .replace(/^[.\s]+|\s+$/g, "");
  if (!clean) return "file";
  if (Buffer.byteLength(clean) <= MAX_NAME_BYTES) return clean;
  const extension = /\.[^.]{1,16}$/.exec(clean)?.[0] ?? "";
  const stem = Array.from(clean.slice(0, clean.length - extension.length));
  while (stem.length && Buffer.byteLength(stem.join("") + extension) > MAX_NAME_BYTES) stem.pop();
  return stem.join("") + extension || "file";
}

function sniffImageType(head: Buffer): NativeImageType | null {
  const ascii = head.toString("latin1");
  if (ascii.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (ascii.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "image/webp";
  return null;
}

async function sizeOf(filePath: string): Promise<number | null> {
  try {
    return (await stat(filePath)).size;
  } catch (err) {
    if (isEnoentError(err)) return null;
    throw err;
  }
}

export interface AttachmentHold {
  commit(): Promise<void>;
  release(): void;
}

/** Files sent with chat messages, kept per chat under `<home>/attachments`. */
export class AttachmentStore {
  private readonly root: string;
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Sends in progress per file. */
  private readonly holds = new Map<string, number>();

  constructor(homeDir: string) {
    this.root = join(homeDir, "attachments");
  }

  sessionDir(sessionId: string): string {
    if (!SESSION_ID_RE.test(sessionId)) throw new AttachmentError(400, "Invalid chat id");
    return join(this.root, sessionId);
  }

  private itemDir(sessionId: string, id: string): string {
    if (!AttachmentIdSchema.safeParse(id).success) {
      throw new AttachmentError(400, "Invalid attachment id");
    }
    return join(this.sessionDir(sessionId), id);
  }

  /** One change at a time per attachment, so a repeated chunk cannot be appended twice. */
  private serialize<T>(sessionId: string, id: string, task: () => Promise<T>): Promise<T> {
    const key = `${sessionId}/${id}`;
    const next = (this.queues.get(key) ?? Promise.resolve()).then(task, task);
    const tail = next.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return next;
  }

  private async readMeta(dir: string): Promise<Meta | null> {
    try {
      return JSON.parse(await readFile(join(dir, META_FILE), "utf8")) as Meta;
    } catch (err) {
      if (isEnoentError(err)) return null;
      throw err;
    }
  }

  private async requireMeta(dir: string): Promise<Meta> {
    const meta = await this.readMeta(dir);
    if (!meta) throw new AttachmentError(404, "Attachment not found");
    return meta;
  }

  private async describe(dir: string, attachment: ChatAttachment): Promise<AttachmentStatus> {
    const finished = await sizeOf(join(dir, attachment.name));
    const received = finished ?? (await sizeOf(join(dir, PART_FILE))) ?? 0;
    return { attachment, received, complete: finished !== null };
  }

  create(sessionId: string, request: CreateAttachmentRequest): Promise<AttachmentStatus> {
    return this.serialize(sessionId, request.uploadId, async () => {
      const dir = this.itemDir(sessionId, request.uploadId);
      const attachment: ChatAttachment = {
        id: request.uploadId,
        name: safeFileName(request.name),
        mimeType: request.mimeType,
        size: request.size,
      };
      const existing = await this.readMeta(dir);
      if (existing) {
        const { name, size } = existing.attachment;
        if (name !== attachment.name || size !== attachment.size) {
          throw new AttachmentError(409, "This upload id belongs to a different file");
        }
        return this.describe(dir, existing.attachment);
      }
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (request.preview) {
        await writeFile(join(dir, PREVIEW_FILE), Buffer.from(request.preview, "base64"), {
          mode: 0o600,
        });
      }
      if (request.size === 0) {
        await writeFile(join(dir, attachment.name), "", { mode: 0o600 });
      }
      await writePrivateJsonAtomic(join(dir, META_FILE), { attachment, sent: false });
      return this.describe(dir, attachment);
    });
  }

  /** Appends only the chunk that starts where the file ends; otherwise reports where that is. */
  append(sessionId: string, id: string, offset: number, data: string): Promise<AttachmentStatus> {
    return this.serialize(sessionId, id, async () => {
      const dir = this.itemDir(sessionId, id);
      const { attachment } = await this.requireMeta(dir);
      const status = await this.describe(dir, attachment);
      if (status.complete || offset !== status.received) return status;
      const chunk = Buffer.from(data, "base64");
      const received = status.received + chunk.length;
      if (received > attachment.size) {
        throw new AttachmentError(413, "Upload is larger than the declared size");
      }
      const part = join(dir, PART_FILE);
      await appendFile(part, chunk, { mode: 0o600 });
      if (received === attachment.size) await rename(part, join(dir, attachment.name));
      return { attachment, received, complete: received === attachment.size };
    });
  }

  /** The uploads a chat has, sent or not. */
  async ids(sessionId: string): Promise<string[]> {
    const found = await readdir(this.sessionDir(sessionId)).catch((err: unknown) => {
      if (isEnoentError(err)) return [];
      throw err;
    });
    return found.filter((id) => AttachmentIdSchema.safeParse(id).success);
  }

  async status(sessionId: string, id: string): Promise<AttachmentStatus> {
    const dir = this.itemDir(sessionId, id);
    return this.describe(dir, (await this.requireMeta(dir)).attachment);
  }

  async preview(sessionId: string, id: string): Promise<string | null> {
    try {
      return (await readFile(join(this.itemDir(sessionId, id), PREVIEW_FILE))).toString("base64");
    } catch (err) {
      if (isEnoentError(err)) return null;
      throw err;
    }
  }

  async readChunk(sessionId: string, id: string, offset: number): Promise<AttachmentChunkResponse> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new AttachmentError(400, "Invalid chunk offset");
    }
    const dir = this.itemDir(sessionId, id);
    const meta = await this.requireMeta(dir);
    const { attachment } = meta;
    const path = join(dir, attachment.name);
    const size = await sizeOf(path);
    if (size === null) {
      if (!meta.sent) {
        throw new AttachmentError(409, `Upload not finished: ${attachment.name}`);
      }
      throw new AttachmentError(404, "Attachment not found");
    }
    if (offset > size) {
      throw new AttachmentError(400, "Chunk offset past end of file");
    }
    const length = Math.min(ATTACHMENT_CHUNK_BYTES, size - offset);
    const buf = Buffer.alloc(length);
    let bytesRead = 0;
    if (length > 0) {
      const handle = await open(path, "r");
      try {
        ({ bytesRead } = await handle.read(buf, 0, length, offset));
      } finally {
        await handle.close();
      }
    }
    const slice = buf.subarray(0, bytesRead);
    const mimeType = offset === 0 ? (sniffImageType(slice) ?? attachment.mimeType) : attachment.mimeType;
    return {
      offset,
      size,
      mimeType,
      data: slice.toString("base64"),
      done: offset + bytesRead >= size,
    };
  }

  async resolve(sessionId: string, ids: readonly string[]): Promise<StoredAttachment[]> {
    const resolved: StoredAttachment[] = [];
    for (const id of new Set(ids)) {
      const dir = this.itemDir(sessionId, id);
      const { attachment } = await this.requireMeta(dir);
      if (!(await this.describe(dir, attachment)).complete) {
        throw new AttachmentError(409, `Upload not finished: ${attachment.name}`);
      }
      const path = join(dir, attachment.name);
      const head = Buffer.alloc(12);
      const handle = await open(path, "r");
      try {
        await handle.read(head, 0, head.length, 0);
      } finally {
        await handle.close();
      }
      resolved.push({ ...attachment, path, imageType: sniffImageType(head) });
    }
    return resolved;
  }

  /**
   * Keeps files from being removed while a message with them is being sent. `commit` once the
   * message is saved, which keeps them for good; `release` if it is not. Each request holds its
   * files separately, so one giving up does not undo another.
   */
  async reserve(sessionId: string, ids: readonly string[]): Promise<AttachmentHold> {
    const held: string[] = [];
    const release = () => {
      for (const id of held.splice(0)) {
        const key = `${sessionId}/${id}`;
        const count = this.holds.get(key)! - 1;
        if (count) this.holds.set(key, count);
        else this.holds.delete(key);
      }
    };
    try {
      for (const id of new Set(ids)) {
        // Queued with removals, so a file cannot disappear between the check and the hold.
        await this.serialize(sessionId, id, async () => {
          await this.requireMeta(this.itemDir(sessionId, id));
          const key = `${sessionId}/${id}`;
          this.holds.set(key, (this.holds.get(key) ?? 0) + 1);
          held.push(id);
        });
      }
    } catch (err) {
      release();
      throw err;
    }
    return {
      release,
      commit: async () => {
        // A failed write leaves the files held, so they stay until a restart.
        for (const id of held) await this.markSent(sessionId, id);
        release();
      },
    };
  }

  private markSent(sessionId: string, id: string): Promise<void> {
    return this.serialize(sessionId, id, async () => {
      const dir = this.itemDir(sessionId, id);
      const meta = await this.requireMeta(dir);
      if (!meta.sent) {
        await writePrivateJsonAtomic(join(dir, META_FILE), { ...meta, sent: true });
      }
    });
  }

  /** Drops an attachment the user took back out of the composer. A sent one stays. */
  remove(sessionId: string, id: string): Promise<boolean> {
    return this.serialize(sessionId, id, async () => {
      const dir = this.itemDir(sessionId, id);
      const meta = await this.readMeta(dir);
      if (!meta || meta.sent || this.holds.has(`${sessionId}/${id}`)) return false;
      await rm(dir, { recursive: true, force: true });
      return true;
    });
  }

  /**
   * Removes day-old files that no saved message lists, and the files of chats that no longer
   * exist. The wait lets an upload for a message that is still being written survive a restart.
   * The saved chat decides, so a crash between saving a message and marking its files keeps them.
   */
  async sweep(chatSessionsDir: string): Promise<void> {
    const cutoff = Date.now() - UNSENT_TTL_MS;
    const isOld = async (path: string) => (await stat(path)).mtimeMs < cutoff;
    for (const sessionId of await readdir(this.root).catch(() => [])) {
      if (!SESSION_ID_RE.test(sessionId)) continue;
      const sessionDir = join(this.root, sessionId);
      // Only a missing chat file counts as deleted; any other error keeps the files.
      let chat: string | null;
      try {
        chat = await readFile(join(chatSessionsDir, `${sessionId}.json`), "utf8");
      } catch (err) {
        if (!isEnoentError(err)) continue;
        chat = null;
      }
      if (chat === null) {
        if (await isOld(sessionDir)) await rm(sessionDir, { recursive: true, force: true });
        continue;
      }
      for (const id of await readdir(sessionDir)) {
        if (!AttachmentIdSchema.safeParse(id).success) continue;
        const dir = join(sessionDir, id);
        // Ids are long random tokens, so finding one in the saved chat means a message lists it.
        if (!chat.includes(`"${id}"`) && (await isOld(dir))) {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }
  }
}
