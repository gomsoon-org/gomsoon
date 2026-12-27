import { describe, expect, it } from "vitest";
import {
  CLIPBOARD_EMPTY_NOTICE,
  CLIPBOARD_TOO_LARGE_NOTICE,
  CLIPBOARD_UNREADABLE_NOTICE,
  readClipboardImage,
} from "./clipboard";

describe("readClipboardImage", () => {
  it("decodes a base64 clipboard image into a File", async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const base64 = Buffer.from(payload).toString("base64");

    const outcome = await readClipboardImage({
      readImage: async () => ({
        status: "ok",
        data: base64,
        mimeType: "image/png",
        name: "Screenshot.png",
      }),
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.file.name).toBe("Screenshot.png");
    expect(outcome.file.type).toBe("image/png");
    expect(new Uint8Array(await outcome.file.arrayBuffer())).toEqual(payload);
  });

  it("reports when the clipboard has no image", async () => {
    const outcome = await readClipboardImage({
      readImage: async () => ({ status: "empty" }),
    });
    expect(outcome).toEqual({ ok: false, message: CLIPBOARD_EMPTY_NOTICE });
  });

  it("reports when the clipboard image is too large", async () => {
    const outcome = await readClipboardImage({
      readImage: async () => ({ status: "too-large" }),
    });
    expect(outcome).toEqual({ ok: false, message: CLIPBOARD_TOO_LARGE_NOTICE });
  });

  it("reports when reading the clipboard fails or returns invalid data", async () => {
    const rejected = await readClipboardImage({
      readImage: async () => {
        throw new Error("boom");
      },
    });
    expect(rejected).toEqual({ ok: false, message: CLIPBOARD_UNREADABLE_NOTICE });

    const missingData = await readClipboardImage({
      readImage: async () => ({ status: "ok", data: "" }),
    });
    expect(missingData).toEqual({ ok: false, message: CLIPBOARD_UNREADABLE_NOTICE });

    const badBase64 = await readClipboardImage({
      readImage: async () => ({ status: "ok", data: "!!!not-base64!!!" }),
    });
    expect(badBase64).toEqual({ ok: false, message: CLIPBOARD_UNREADABLE_NOTICE });
  });
});
