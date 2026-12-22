import { createReadStream } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import type {
  NativeSessionProvider,
  NativeSessionSummary,
  TranscriptMessage,
} from "@gomsoon/protocol";

export interface DiscoveredNativeSession extends NativeSessionSummary {
  provider: NativeSessionProvider;
  sourcePath: string;
  transcriptPath?: string;
}

export interface ScannerRoots {
  claudeDir?: string;
  codexDir?: string;
  geminiDir?: string;
}

export const METADATA_GENERATION_PROMPT_PREFIX =
  "Generate metadata for a coding agent based on the user prompt.";

export const MAX_TRANSCRIPT_MESSAGES = 200;
export const MAX_MESSAGE_TEXT_CHARS = 8_000;
export const MAX_TOOL_SUMMARY_CHARS = 300;
export const MAX_PREVIEW_CHARS = 240;
export const MAX_TITLE_CHARS = 140;
export const DEFAULT_SCAN_CONCURRENCY = 8;
export const MAX_SUMMARY_CACHE_ENTRIES = 5_000;
export const HEAD_TAIL_THRESHOLD_BYTES = 160 * 1024;

export function truncateText(raw: string, maxChars: number): { text: string; clipped: boolean } {
  if (raw.length <= maxChars) return { text: raw, clipped: false };
  return { text: `${raw.slice(0, Math.max(0, maxChars - 1))}…`, clipped: true };
}

export function cleanPreviewLine(raw: string, maxChars = MAX_PREVIEW_CHARS): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return truncateText(collapsed, maxChars).text;
}

export function deriveTitleFromPrompt(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? prompt.trim();
  return cleanPreviewLine(firstLine, MAX_TITLE_CHARS) || "Untitled session";
}

export function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function toIsoTimestamp(value: unknown, fallback: Date): string {
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed) && parsed > 0) {
      return new Date(parsed).toISOString();
    }
  } else if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  return fallback.toISOString();
}

export class BoundedTranscriptCollector {
  private readonly kept: TranscriptMessage[] = [];
  private totalMessages = 0;
  private truncated = false;

  push(msg: TranscriptMessage): void {
    this.totalMessages += 1;
    const textResult = truncateText(msg.text, MAX_MESSAGE_TEXT_CHARS);
    if (textResult.clipped) this.truncated = true;
    const toolCalls = (msg.toolCalls ?? []).map((tc) => {
      const sum = truncateText(tc.summary, MAX_TOOL_SUMMARY_CHARS);
      if (sum.clipped) this.truncated = true;
      return { ...tc, summary: sum.text };
    });
    if (this.kept.length >= MAX_TRANSCRIPT_MESSAGES) {
      this.kept.shift();
      this.truncated = true;
    }
    this.kept.push({ ...msg, text: textResult.text, toolCalls });
  }

  get length(): number {
    return this.kept.length;
  }

  result(): { messages: TranscriptMessage[]; truncated: boolean; totalMessages: number } {
    return {
      messages: this.kept,
      truncated: this.truncated,
      totalMessages: this.totalMessages,
    };
  }
}

export function dedupeAndSortSessions(
  items: ReadonlyArray<DiscoveredNativeSession | null>,
): DiscoveredNativeSession[] {
  const deduped = new Map<string, DiscoveredNativeSession>();
  for (const item of items) {
    if (!item) continue;
    const existing = deduped.get(item.nativeId);
    if (!existing || Date.parse(item.updatedAt) > Date.parse(existing.updatedAt)) {
      deduped.set(item.nativeId, item);
    }
  }
  return Array.from(deduped.values()).sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
}

export function pruneSummaryCache<T>(
  cache: Map<string, T>,
  activeKeys: ReadonlySet<string>,
): void {
  for (const key of cache.keys()) {
    if (!activeKeys.has(key) || cache.size > MAX_SUMMARY_CACHE_ENTRIES) {
      cache.delete(key);
    }
  }
}

const HEAD_SLICE_BYTES = 64 * 1024;
const TAIL_SLICE_BYTES = 64 * 1024;

/**
 * Reads complete JSONL lines from a file quickly for summary discovery.
 * Small files are read in full; large files read the first and last 64 KiB
 * so multi-megabyte transcripts never stall bulk discovery.
 */
export async function readSummaryJsonlLines(filePath: string, size: number): Promise<string[]> {
  if (size <= HEAD_TAIL_THRESHOLD_BYTES) {
    const raw = await readFile(filePath, "utf8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  const handle = await open(filePath, "r");
  try {
    const headBuf = Buffer.alloc(HEAD_SLICE_BYTES);
    const tailBuf = Buffer.alloc(TAIL_SLICE_BYTES);
    const [headRes, tailRes] = await Promise.all([
      handle.read(headBuf, 0, HEAD_SLICE_BYTES, 0),
      handle.read(tailBuf, 0, TAIL_SLICE_BYTES, Math.max(0, size - TAIL_SLICE_BYTES)),
    ]);

    const headText = headBuf.subarray(0, headRes.bytesRead).toString("utf8");
    const headLines = headText.split(/\r?\n/);
    // Drop trailing partial line from head chunk.
    if (headLines.length > 1) headLines.pop();

    const tailText = tailBuf.subarray(0, tailRes.bytesRead).toString("utf8");
    const tailLines = tailText.split(/\r?\n/);
    // Drop leading partial line from tail chunk.
    if (tailLines.length > 1) tailLines.shift();

    return [...headLines, ...tailLines].map((line) => line.trim()).filter(Boolean);
  } finally {
    await handle.close();
  }
}

export async function forEachJsonlLine(
  filePath: string,
  onLine: (line: string, index: number) => void | boolean,
): Promise<void> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let index = 0;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const keepGoing = onLine(trimmed, index++);
      if (keepGoing === false) {
        rl.close();
        stream.destroy();
        break;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );
  return results;
}
