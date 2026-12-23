import { MAX_ATTACHMENT_PREVIEW_BYTES } from "@gomsoon/protocol";
import { toBase64 } from "./upload";

/** Longest side of a photo after preparation; providers scale larger images down anyway. */
const MAX_PHOTO_EDGE = 2000;
/** Photos above this are re-encoded so they can still be sent as image input. */
const MAX_PHOTO_BYTES = 3.5 * 1024 * 1024;
const PREVIEW_EDGE = 160;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

interface Size {
  width: number;
  height: number;
}

export function scaledSize(width: number, height: number, maxEdge: number): Size {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function shouldReencode(mimeType: string, bytes: number, size: Size): boolean {
  if (!PHOTO_TYPES.has(mimeType)) return false;
  return bytes > MAX_PHOTO_BYTES || Math.max(size.width, size.height) > MAX_PHOTO_EDGE;
}

function draw(bitmap: ImageBitmap, size: Size, type: string, quality: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Cannot process this image");
  if (type === "image/jpeg") {
    // JPEG has no transparency; without this, transparent areas turn black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, size.width, size.height);
  }
  context.drawImage(bitmap, 0, 0, size.width, size.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        // Zeroing the canvas frees its pixels right away, which matters with many large photos.
        canvas.width = 0;
        canvas.height = 0;
        if (blob) resolve(blob);
        else reject(new Error("Cannot process this image"));
      },
      type,
      quality,
    );
  });
}

export interface PreparedFile {
  name: string;
  mimeType: string;
  blob: Blob;
  preview?: string;
}

/** Shrinks a large photo and makes its preview. Other files, and unreadable images, stay as they are. */
export async function prepareFile(file: File): Promise<PreparedFile> {
  const original: PreparedFile = {
    name: file.name || "file",
    mimeType: file.type || "application/octet-stream",
    blob: file,
  };
  if (!original.mimeType.startsWith("image/")) return original;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return original;
  }
  try {
    const prepared = { ...original };
    if (shouldReencode(original.mimeType, file.size, bitmap)) {
      const size = scaledSize(bitmap.width, bitmap.height, MAX_PHOTO_EDGE);
      let blob = await draw(bitmap, size, original.mimeType === "image/png" ? "image/png" : "image/jpeg", 0.85);
      if (blob.size > MAX_PHOTO_BYTES) blob = await draw(bitmap, size, "image/jpeg", 0.85);
      prepared.blob = blob;
      prepared.mimeType = blob.type;
      if (blob.type !== original.mimeType) {
        const extension = blob.type === "image/png" ? "png" : "jpg";
        prepared.name = `${original.name.replace(/\.[^.]*$/, "")}.${extension}`;
      }
    }
    const thumbnail = scaledSize(bitmap.width, bitmap.height, PREVIEW_EDGE);
    const preview = await draw(bitmap, thumbnail, "image/jpeg", 0.7);
    if (preview.size <= MAX_ATTACHMENT_PREVIEW_BYTES) prepared.preview = await toBase64(preview);
    return prepared;
  } finally {
    bitmap.close();
  }
}
