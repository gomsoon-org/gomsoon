import { registerPlugin } from "@capacitor/core";

export interface ClipboardImageResponse {
  status: "ok" | "empty" | "too-large" | "unreadable";
  data?: string;
  mimeType?: string;
  name?: string;
}

export interface ClipboardImagePlugin {
  readImage(): Promise<ClipboardImageResponse>;
}

export type ClipboardImageOutcome =
  | { ok: true; file: File }
  | { ok: false; message: string };

const defaultPlugin = registerPlugin<ClipboardImagePlugin>("ClipboardImage");

export const CLIPBOARD_EMPTY_NOTICE = "No image in clipboard.";
export const CLIPBOARD_TOO_LARGE_NOTICE = "Clipboard image is too large.";
export const CLIPBOARD_UNREADABLE_NOTICE = "Could not read the image from the clipboard.";

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Reads an image from the native Android clipboard and wraps it as a browser File. */
export async function readClipboardImage(
  plugin: ClipboardImagePlugin = defaultPlugin,
): Promise<ClipboardImageOutcome> {
  let response: ClipboardImageResponse;
  try {
    response = await plugin.readImage();
  } catch {
    return { ok: false, message: CLIPBOARD_UNREADABLE_NOTICE };
  }

  if (response.status === "empty") {
    return { ok: false, message: CLIPBOARD_EMPTY_NOTICE };
  }
  if (response.status === "too-large") {
    return { ok: false, message: CLIPBOARD_TOO_LARGE_NOTICE };
  }
  if (response.status !== "ok" || !response.data) {
    return { ok: false, message: CLIPBOARD_UNREADABLE_NOTICE };
  }

  try {
    const bytes = decodeBase64(response.data);
    if (bytes.byteLength === 0) {
      return { ok: false, message: CLIPBOARD_UNREADABLE_NOTICE };
    }
    const mimeType = response.mimeType || "image/png";
    const name = response.name || "clipboard-image.png";
    return { ok: true, file: new File([bytes], name, { type: mimeType }) };
  } catch {
    return { ok: false, message: CLIPBOARD_UNREADABLE_NOTICE };
  }
}
