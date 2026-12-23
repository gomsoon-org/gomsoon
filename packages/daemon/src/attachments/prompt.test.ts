import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acpPrompt,
  claudeContent,
  codexInput,
  directoryArgs,
  imageArgs,
  inlineImages,
  MAX_INLINE_IMAGE_BYTES,
  withAttachedFiles,
} from "./prompt.js";
import type { StoredAttachment } from "./store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function file(overrides: Partial<StoredAttachment> = {}): StoredAttachment {
  return {
    id: "0123456789abcdef",
    name: "photo.png",
    mimeType: "image/png",
    size: 4,
    path: "/files/photo.png",
    imageType: "image/png",
    ...overrides,
  };
}

async function savedImage(bytes: string): Promise<StoredAttachment> {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-prompt-"));
  tempDirs.push(dir);
  const path = join(dir, "photo.png");
  await writeFile(path, bytes);
  return file({ path, size: bytes.length });
}

describe("attachment prompts", () => {
  it("lists attached file paths after the message, also when there is no text", () => {
    const paths = ["/files/a.png", "/files/b.pdf"];
    expect(withAttachedFiles("Compare these", paths)).toBe(
      "Compare these\n\nAttached files (saved on this computer):\n- /files/a.png\n- /files/b.pdf",
    );
    expect(withAttachedFiles("", paths)).toBe(
      "Attached files (saved on this computer):\n- /files/a.png\n- /files/b.pdf",
    );
    expect(withAttachedFiles("Hello", [])).toBe("Hello");
  });

  it("sends only real images within the size limits as image input", () => {
    const pdf = file({ name: "doc.pdf", imageType: null });
    const huge = file({ name: "huge.png", size: MAX_INLINE_IMAGE_BYTES + 1 });
    const large = (n: number) => file({ name: `${n}.png`, size: MAX_INLINE_IMAGE_BYTES });
    const picked = inlineImages([pdf, huge, large(1), large(2), large(3), large(4), large(5)]);
    expect(picked.map((f) => f.name)).toEqual(["1.png", "2.png", "3.png", "4.png"]);
  });

  it("gives Claude base64 image blocks before the text", async () => {
    const image = await savedImage("abcd");
    expect(await claudeContent("Describe", [])).toBe("Describe");
    expect(await claudeContent("Describe", [image])).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "YWJjZA==" },
      },
      { type: "text", text: "Describe" },
    ]);
  });

  it("gives Codex local image paths", () => {
    expect(codexInput("Describe", [file()])).toEqual([
      { type: "text", text: "Describe" },
      { type: "localImage", path: "/files/photo.png" },
    ]);
  });

  it("gives ACP agents image blocks only when they accept images", async () => {
    const image = await savedImage("abcd");
    expect(await acpPrompt("Describe", [image], null)).toEqual([
      { type: "text", text: "Describe" },
    ]);
    expect(await acpPrompt("Describe", [image], { promptCapabilities: { image: true } })).toEqual([
      { type: "text", text: "Describe" },
      { type: "image", mimeType: "image/png", data: "YWJjZA==" },
    ]);
  });

  it("builds one command line argument per value and leaves out paths a CLI would split", () => {
    const plain = file();
    const comma = file({ path: "/files/a,b.png" });
    expect(imageArgs([plain, comma])).toEqual(["--image=/files/photo.png"]);
    expect(directoryArgs("--include-directories", "/files")).toEqual([
      "--include-directories=/files",
    ]);
    expect(directoryArgs("--include-directories", "/a,b")).toEqual([]);
    expect(directoryArgs("--include-directories", null)).toEqual([]);
  });
});
