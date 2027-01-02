import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { SessionTranscript, TranscriptToolCall } from "@gomsoon/protocol";
import {
  BoundedTranscriptCollector,
  DEFAULT_SCAN_CONCURRENCY,
  HEAD_TAIL_THRESHOLD_BYTES,
  METADATA_GENERATION_PROMPT_PREFIX,
  cleanPreviewLine,
  dedupeAndSortSessions,
  deriveTitleFromPrompt,
  forEachJsonlLine,
  isMissingFileError,
  mapWithConcurrency,
  pruneSummaryCache,
  readSummaryJsonlLines,
  toIsoTimestamp,
  truncateText,
  type DiscoveredNativeSession,
} from "./types.js";

const claudeSummaryCache = new Map<string, { sig: string; value: DiscoveredNativeSession | null }>();

export interface ScanClaudeOptions {
  claudeDir?: string;
  concurrency?: number;
}

export const IGNORED_CLAUDE_USER_PREFIXES = [
  "<local-command-",
  "<task-notification>",
  "<system-reminder>",
];

export function formatClaudeCommandTag(trimmed: string): string | null {
  if (!trimmed.includes("<command-name>") && !trimmed.includes("<command-message>")) {
    return null;
  }
  const nameMatch = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(trimmed);
  const argsMatch = /<command-args>\s*([\s\S]*?)\s*<\/command-args>/.exec(trimmed);
  const msgMatch = /<command-message>\s*([^<]+?)\s*<\/command-message>/.exec(trimmed);
  const cmdName = nameMatch?.[1]?.trim() || (msgMatch?.[1] ? `/${msgMatch[1].trim()}` : "");
  const cmdArgs = argsMatch?.[1]?.trim() ?? "";
  if (!cmdName) return null;
  return cmdArgs ? `${cmdName} ${cmdArgs}` : cmdName;
}

function extractClaudeUserText(content: unknown): string | null {
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (!trimmed) return null;
    if (IGNORED_CLAUDE_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
      return null;
    }
    const formattedCmd = formatClaudeCommandTag(trimmed);
    if (formattedCmd !== null) return formattedCmd;
    return trimmed;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        const t = (block as { text: string }).text.trim();
        if (!t || IGNORED_CLAUDE_USER_PREFIXES.some((prefix) => t.startsWith(prefix))) continue;
        const formattedCmd = formatClaudeCommandTag(t);
        parts.push(formattedCmd ?? t);
      }
    }
    return parts.length > 0 ? parts.join("\n") : null;
  }
  return null;
}

function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  for (const key of ["file_path", "path", "command", "cmd", "pattern", "query", "url"]) {
    if (typeof rec[key] === "string" && rec[key].trim().length > 0) {
      return truncateText(rec[key].trim(), 240).text;
    }
  }
  try {
    return truncateText(JSON.stringify(rec), 240).text;
  } catch {
    return "";
  }
}

function extractClaudeAssistantParts(content: unknown): {
  text: string;
  toolCalls: TranscriptToolCall[];
} {
  if (typeof content === "string") {
    return { text: content.trim(), toolCalls: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", toolCalls: [] };
  }
  const textParts: string[] = [];
  const toolCalls: TranscriptToolCall[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item["type"] === "text" && typeof item["text"] === "string") {
      const t = item["text"].trim();
      if (t) textParts.push(t);
    } else if (item["type"] === "tool_use" && typeof item["name"] === "string") {
      toolCalls.push({
        id:
          typeof item["id"] === "string" && item["id"].length > 0
            ? item["id"]
            : `tool-${toolCalls.length}`,
        name: item["name"],
        status: "done",
        summary: summarizeToolInput(item["input"]),
      });
    }
  }
  return { text: textParts.join("\n"), toolCalls };
}

async function parseClaudeSummary(
  filePath: string,
  mtime: Date,
  size: number,
): Promise<DiscoveredNativeSession | null> {
  const sig = `${mtime.getTime()}:${size}`;
  const cached = claudeSummaryCache.get(filePath);
  if (cached && cached.sig === sig) {
    return cached.value ? { ...cached.value } : null;
  }

  const state = {
    sessionId: basename(filePath, ".jsonl"),
    cwd: null as string | null,
    customTitle: null as string | null,
    firstPrompt: null as string | null,
    lastPrompt: null as string | null,
    sawSidechain: false,
    sawNonSidechainUser: false,
    messageCount: 0,
    latestTimestamp: null as string | null,
  };

  const consumeLine = (line: string) => {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (
      typeof record["sessionId"] === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(record["sessionId"].trim()) &&
      !record["sessionId"].includes("..")
    ) {
      state.sessionId = record["sessionId"].trim();
    }
    if (!state.cwd && typeof record["cwd"] === "string" && record["cwd"].trim()) {
      state.cwd = record["cwd"].trim();
    }
    if (typeof record["timestamp"] === "string" && record["timestamp"].trim()) {
      state.latestTimestamp = record["timestamp"].trim();
    }

    const type = record["type"];
    if (type === "custom-title" && typeof record["customTitle"] === "string") {
      const cleaned = record["customTitle"].trim();
      if (cleaned) state.customTitle = cleaned;
      return;
    }

    if (type === "user") {
      if (record["isSidechain"] === true) {
        state.sawSidechain = true;
        return;
      }
      if (record["isMeta"] === true) return;
      const msg = record["message"] as Record<string, unknown> | undefined;
      const text = extractClaudeUserText(msg?.["content"]);
      if (!text) return;
      state.sawNonSidechainUser = true;
      state.messageCount += 1;
      if (!state.firstPrompt) state.firstPrompt = text;
      state.lastPrompt = text;
      return;
    }

    if (type === "assistant") {
      const msg = record["message"] as Record<string, unknown> | undefined;
      const parts = extractClaudeAssistantParts(msg?.["content"]);
      if (parts.text || parts.toolCalls.length > 0) {
        state.messageCount += 1;
      }
    }
  };

  const lines = await readSummaryJsonlLines(filePath, size);
  for (const line of lines) {
    consumeLine(line);
  }

  // Fallback for large files where boilerplate or long lines pushed cwd/firstPrompt past the head/tail window.
  if (size > HEAD_TAIL_THRESHOLD_BYTES && (!state.cwd || !state.firstPrompt)) {
    await forEachJsonlLine(filePath, (line) => {
      consumeLine(line);
      if (state.cwd && state.firstPrompt) return false;
      return undefined;
    });
  }

  let result: DiscoveredNativeSession | null = null;
  if (
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(state.sessionId) &&
    !state.sessionId.includes("..") &&
    !(state.sawSidechain && !state.sawNonSidechainUser) &&
    state.cwd &&
    state.firstPrompt &&
    !state.firstPrompt.trimStart().startsWith(METADATA_GENERATION_PROMPT_PREFIX)
  ) {
    const title = state.customTitle
      ? cleanPreviewLine(state.customTitle, 140)
      : deriveTitleFromPrompt(state.firstPrompt);
    result = {
      provider: "claude",
      nativeId: state.sessionId,
      cwd: state.cwd,
      title,
      firstPromptPreview: cleanPreviewLine(state.firstPrompt),
      lastPromptPreview: state.lastPrompt
        ? cleanPreviewLine(state.lastPrompt)
        : cleanPreviewLine(state.firstPrompt),
      messageCount: state.messageCount,
      updatedAt: toIsoTimestamp(state.latestTimestamp, mtime),
      sourcePath: filePath,
    };
  }
  claudeSummaryCache.set(filePath, { sig, value: result ? { ...result } : null });
  return result;
}

export async function scanClaudeSessions(
  options: ScanClaudeOptions = {},
): Promise<DiscoveredNativeSession[]> {
  const claudeDir =
    options.claudeDir ?? process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude");
  const projectsRoot = join(claudeDir, "projects");

  let projectEntries;
  try {
    projectEntries = await readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }

  const candidateFiles: Array<{ path: string; mtime: Date; size: number }> = [];
  const dirErrors: Error[] = [];
  for (const dirEntry of projectEntries) {
    if (!dirEntry.isDirectory()) continue;
    const projectPath = join(projectsRoot, dirEntry.name);
    let files;
    try {
      files = await readdir(projectPath, { withFileTypes: true });
    } catch (error) {
      if (!isMissingFileError(error)) {
        dirErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
      continue;
    }
    for (const fileEntry of files) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith(".jsonl")) continue;
      const fullPath = join(projectPath, fileEntry.name);
      try {
        const st = await stat(fullPath);
        if (st.size === 0) continue;
        candidateFiles.push({ path: fullPath, mtime: st.mtime, size: st.size });
      } catch (error) {
        if (!isMissingFileError(error)) {
          dirErrors.push(error instanceof Error ? error : new Error(String(error)));
        }
      }
    }
  }

  if (candidateFiles.length === 0 && dirErrors.length > 0) {
    throw new AggregateError(
      dirErrors,
      `Failed to read Claude project directories: ${dirErrors[0]!.message}`,
    );
  }

  candidateFiles.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());

  const fileErrors: Error[] = [];
  const parsed = await mapWithConcurrency(
    candidateFiles,
    options.concurrency ?? DEFAULT_SCAN_CONCURRENCY,
    async (candidate) => {
      try {
        return await parseClaudeSummary(candidate.path, candidate.mtime, candidate.size);
      } catch (error) {
        if (!isMissingFileError(error)) {
          fileErrors.push(error instanceof Error ? error : new Error(String(error)));
        }
        return null;
      }
    },
  );

  if (candidateFiles.length > 0 && fileErrors.length === candidateFiles.length) {
    throw new AggregateError(
      fileErrors,
      `Failed to read Claude transcripts: ${fileErrors[0]!.message}`,
    );
  }

  pruneSummaryCache(claudeSummaryCache, new Set(candidateFiles.map((c) => c.path)));
  return dedupeAndSortSessions(parsed);
}

export async function extractClaudeTranscript(
  filePath: string,
  meta: { sessionId: string; nativeId: string },
): Promise<SessionTranscript> {
  const collector = new BoundedTranscriptCollector();
  let seq = 0;

  await forEachJsonlLine(filePath, (line) => {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = record["type"];
    const ts =
      typeof record["timestamp"] === "string" && !Number.isNaN(Date.parse(record["timestamp"]))
        ? new Date(Date.parse(record["timestamp"])).toISOString()
        : undefined;

    if (type === "user") {
      if (record["isSidechain"] === true || record["isMeta"] === true) return;
      const msg = record["message"] as Record<string, unknown> | undefined;
      const text = extractClaudeUserText(msg?.["content"]);
      if (!text) return;
      collector.push({
        id: typeof record["uuid"] === "string" ? record["uuid"] : `claude-u-${seq++}`,
        role: "user",
        text,
        ...(ts ? { timestamp: ts } : {}),
        toolCalls: [],
      });
      return;
    }

    if (type === "assistant") {
      const msg = record["message"] as Record<string, unknown> | undefined;
      const parts = extractClaudeAssistantParts(msg?.["content"]);
      if (!parts.text && parts.toolCalls.length === 0) return;
      collector.push({
        id: typeof record["uuid"] === "string" ? record["uuid"] : `claude-a-${seq++}`,
        role: "assistant",
        text: parts.text || "(Tool execution)",
        ...(ts ? { timestamp: ts } : {}),
        toolCalls: parts.toolCalls,
      });
    }
  });

  const capped = collector.result();
  return {
    sessionId: meta.sessionId,
    provider: "claude",
    nativeId: meta.nativeId,
    messages: capped.messages,
    truncated: capped.truncated,
    totalMessages: capped.totalMessages,
    extractedAt: new Date().toISOString(),
  };
}
