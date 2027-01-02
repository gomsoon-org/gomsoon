import type { AttachmentChunkResponse } from "@gomsoon/protocol";
import { fetchAttachmentChunk } from "../api";

export type ChunkFetcher = (
  sessionId: string,
  id: string,
  offset: number,
  signal?: AbortSignal,
) => Promise<AttachmentChunkResponse>;

function fromBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function downloadAttachment(
  fetchChunk: ChunkFetcher,
  sessionId: string,
  id: string,
  options: { signal?: AbortSignal } = {},
): Promise<Blob> {
  const stopIfCancelled = () => {
    if (options.signal?.aborted) throw new Error("Download cancelled");
  };
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  let mimeType = "application/octet-stream";

  while (true) {
    stopIfCancelled();
    const chunk = await fetchChunk(sessionId, id, offset, options.signal);
    stopIfCancelled();
    if (offset === 0 && chunk.mimeType) mimeType = chunk.mimeType;
    const bytes = chunk.data ? fromBase64(chunk.data) : new Uint8Array(new ArrayBuffer(0));
    if (bytes.length > 0) parts.push(bytes);
    offset += bytes.length;
    if (chunk.done) break;
    if (bytes.length === 0) throw new Error("Download stalled");
  }

  return new Blob(parts, { type: mimeType });
}

export function loadAttachmentBlob(
  sessionId: string,
  id: string,
  options: { signal?: AbortSignal } = {},
): Promise<Blob> {
  return downloadAttachment(fetchAttachmentChunk, sessionId, id, options);
}
