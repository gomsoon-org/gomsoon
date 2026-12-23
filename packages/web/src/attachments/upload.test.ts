import { describe, expect, it } from "vitest";
import {
  ATTACHMENT_CHUNK_BYTES,
  type AttachmentChunkRequest,
  type AttachmentStatus,
  type CreateAttachmentRequest,
} from "@gomsoon/protocol";
import { uploadAttachment, type UploadApi } from "./upload";

/** Keeps uploaded bytes the way the daemon does, and can drop the connection once. */
function fakeDaemon(options: { failAtOffset?: number; stuck?: boolean } = {}) {
  let stored = Buffer.alloc(0);
  let request: CreateAttachmentRequest | null = null;
  let failAtOffset = options.failAtOffset;
  const offsets: number[] = [];
  const status = (): AttachmentStatus => ({
    attachment: {
      id: request!.uploadId,
      name: request!.name,
      mimeType: request!.mimeType,
      size: request!.size,
    },
    received: stored.length,
    complete: stored.length === request!.size,
  });
  const api: UploadApi = {
    async create(_sessionId, next) {
      request ??= next;
      return status();
    },
    async chunk(_sessionId, _id, chunk: AttachmentChunkRequest) {
      offsets.push(chunk.offset);
      if (chunk.offset === failAtOffset) {
        failAtOffset = undefined;
        throw new Error("connection lost");
      }
      if (!options.stuck && chunk.offset === stored.length) {
        stored = Buffer.concat([stored, Buffer.from(chunk.data, "base64")]);
      }
      return status();
    },
  };
  return { api, offsets, stored: () => stored };
}

const bytes = Buffer.alloc(ATTACHMENT_CHUNK_BYTES * 2 + 5).map((_, i) => i % 251);
const file = {
  id: "upload-000000000001",
  name: "scan.pdf",
  mimeType: "application/pdf",
  blob: new Blob([bytes]),
};

describe("attachment upload", () => {
  it("sends the file in chunks and reports progress", async () => {
    const daemon = fakeDaemon();
    const progress: number[] = [];
    const attachment = await uploadAttachment(daemon.api, "chat-1", file, {
      onProgress: (sent) => progress.push(sent),
    });
    expect(attachment).toEqual({
      id: file.id,
      name: "scan.pdf",
      mimeType: "application/pdf",
      size: bytes.length,
    });
    expect(daemon.stored().equals(bytes)).toBe(true);
    expect(progress).toEqual([0, ATTACHMENT_CHUNK_BYTES, ATTACHMENT_CHUNK_BYTES * 2, bytes.length]);
  });

  it("continues after a lost connection without sending received bytes again", async () => {
    const daemon = fakeDaemon({ failAtOffset: ATTACHMENT_CHUNK_BYTES });
    await expect(uploadAttachment(daemon.api, "chat-1", file)).rejects.toThrow("connection lost");
    await uploadAttachment(daemon.api, "chat-1", file);
    expect(daemon.stored().equals(bytes)).toBe(true);
    expect(daemon.offsets).toEqual([
      0,
      ATTACHMENT_CHUNK_BYTES,
      ATTACHMENT_CHUNK_BYTES,
      ATTACHMENT_CHUNK_BYTES * 2,
    ]);
  });

  it("gives up when the daemon stops taking bytes", async () => {
    const daemon = fakeDaemon({ stuck: true });
    await expect(uploadAttachment(daemon.api, "chat-1", file)).rejects.toThrow("Upload stalled");
    expect(daemon.offsets.length).toBeLessThanOrEqual(3);
  });

  it("stops sending once it is cancelled", async () => {
    const daemon = fakeDaemon();
    const controller = new AbortController();
    await expect(
      uploadAttachment(daemon.api, "chat-1", file, {
        signal: controller.signal,
        onProgress: (sent) => {
          if (sent > 0) controller.abort();
        },
      }),
    ).rejects.toThrow("Upload cancelled");
    expect(daemon.offsets).toEqual([0]);
  });
});
