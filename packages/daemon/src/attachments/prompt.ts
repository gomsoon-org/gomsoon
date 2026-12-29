import { readFile } from "node:fs/promises";
import type { ChatAttachment, ChatMessage } from "@gomsoon/protocol";
import type { StoredAttachment } from "./store.js";

/** Providers reject larger image input, so bigger files are only listed by path. */
export const MAX_INLINE_IMAGE_BYTES = 3.75 * 1024 * 1024;
const MAX_INLINE_TOTAL_BYTES = 15 * 1024 * 1024;

/** What a running turn needs besides its prompt text. */
export interface TurnAttachments {
  /** Holds every file of the chat; providers get read access to it. */
  directory: string;
  /** Images of the current message that are sent as image input. */
  images: StoredAttachment[];
}

/** What a saved message keeps about a file: no local path. */
export function toChatAttachment({ id, name, mimeType, size }: StoredAttachment): ChatAttachment {
  return { id, name, mimeType, size };
}

export function turnAttachments(
  directory: string,
  files: readonly StoredAttachment[],
): TurnAttachments {
  return { directory, images: inlineImages(files) };
}

export function withAttachedFiles(text: string, paths: readonly string[]): string {
  if (paths.length === 0) return text;
  const list = `Attached files (saved on this computer):\n${paths.map((p) => `- ${p}`).join("\n")}`;
  return text ? `${text}\n\n${list}` : list;
}

export function inlineImages(files: readonly StoredAttachment[]): StoredAttachment[] {
  let total = 0;
  return files.filter((file) => {
    if (!file.imageType || file.size > MAX_INLINE_IMAGE_BYTES) return false;
    if (total + file.size > MAX_INLINE_TOTAL_BYTES) return false;
    total += file.size;
    return true;
  });
}

async function base64Of(file: StoredAttachment): Promise<string> {
  return (await readFile(file.path)).toString("base64");
}

/** The `content` of a Claude stream-json user message. */
export async function claudeContent(
  prompt: string,
  images: readonly StoredAttachment[],
): Promise<string | unknown[]> {
  if (images.length === 0) return prompt;
  const blocks: unknown[] = [];
  for (const image of images) {
    blocks.push({
      type: "image",
      source: { type: "base64", media_type: image.imageType, data: await base64Of(image) },
    });
  }
  return [...blocks, { type: "text", text: prompt }];
}

/** The `input` of a Codex app-server `turn/start`. */
export function codexInput(prompt: string, images: readonly StoredAttachment[]): unknown[] {
  return [
    { type: "text", text: prompt },
    ...images.map((image) => ({ type: "localImage", path: image.path })),
  ];
}

/** The `prompt` of an ACP `session/prompt`, following what the agent says it accepts. */
export async function acpPrompt(
  prompt: string,
  images: readonly StoredAttachment[],
  agentCapabilities: Record<string, unknown> | null,
): Promise<unknown[]> {
  const blocks: unknown[] = [{ type: "text", text: prompt }];
  const accepts = agentCapabilities?.["promptCapabilities"] as { image?: unknown } | undefined;
  if (accepts?.image === true) blocks.push(...await imageBlocks(images));
  return blocks;
}

export async function imageBlocks(images: readonly StoredAttachment[]) {
  const blocks = [];
  for (const image of images) {
    blocks.push({ type: "image", mimeType: image.imageType, data: await base64Of(image) });
  }
  return blocks;
}

export function acpAcceptsDirectories(
  agentCapabilities: Record<string, unknown> | null,
): boolean {
  const session = agentCapabilities?.["sessionCapabilities"] as
    | { additionalDirectories?: unknown }
    | undefined;
  return Boolean(session?.additionalDirectories);
}

// Codex and Gemini split these values at commas; such a path stays in the prompt text only.
const splittable = (path: string) => path.includes(",");

export function imageArgs(images: readonly StoredAttachment[]): string[] {
  return images.filter((image) => !splittable(image.path)).map((image) => `--image=${image.path}`);
}

export function directoryArgs(flag: string, directory: string | null | undefined): string[] {
  return directory && !splittable(directory) ? [`${flag}=${directory}`] : [];
}

/**
 * Adds where the files of earlier messages are saved, so a handed-over conversation still finds
 * them. Each file has its own folder, named after its id; the folder is given once per message
 * and the list goes first, so a long list does not push the message text out of a trimmed handoff.
 */
export function withAttachmentPaths(
  messages: readonly ChatMessage[],
  directory: string,
): ChatMessage[] {
  return messages.map((message) => {
    if (!message.attachments?.length) return message;
    const list = message.attachments.map((a) => `- ${a.id}/${a.name}`).join("\n");
    // The folder follows the list: a trimmed handoff keeps the end, so rows never lose it.
    const files = `Attached files (saved on this computer):\n${list}\nAll in ${directory}`;
    return { ...message, text: message.text ? `${files}\n\n${message.text}` : files };
  });
}
