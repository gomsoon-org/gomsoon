import { describe, expect, it, vi } from "vitest";
import type { AttachmentChunkResponse } from "@gomsoon/protocol";
import { downloadAttachment } from "./download";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("attachment download", () => {
  it("downloads all chunks in order and returns a Blob with the first chunk mimeType", async () => {
    const full = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4, 5, 6]);
    const fetchChunk = vi.fn(async (_sessionId: string, _id: string, offset: number): Promise<AttachmentChunkResponse> => {
      const slice = full.subarray(offset, offset + 6);
      return {
        offset,
        size: full.length,
        mimeType: offset === 0 ? "image/png" : "application/octet-stream",
        data: b64(slice),
        done: offset + slice.length >= full.length,
      };
    });

    const blob = await downloadAttachment(fetchChunk, "chat-1", "att-1");
    expect(fetchChunk.mock.calls.map((c) => c[2])).toEqual([0, 6, 12]);
    expect(blob.type).toBe("image/png");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(full);
  });

  it("stops when aborted and rejects if a server stalls without finishing", async () => {
    const controller = new AbortController();
    const fetchChunk = vi.fn(async (): Promise<AttachmentChunkResponse> => {
      controller.abort();
      return { offset: 0, size: 10, mimeType: "image/png", data: b64(new Uint8Array([1, 2])), done: false };
    });

    await expect(
      downloadAttachment(fetchChunk, "chat-1", "att-1", { signal: controller.signal }),
    ).rejects.toThrow(/cancel/i);
    expect(fetchChunk).toHaveBeenCalledTimes(1);

    const stalled = vi.fn(async (): Promise<AttachmentChunkResponse> => ({
      offset: 0,
      size: 10,
      mimeType: "image/png",
      data: "",
      done: false,
    }));
    await expect(downloadAttachment(stalled, "chat-1", "att-1")).rejects.toThrow(/stall/i);
  });
});
