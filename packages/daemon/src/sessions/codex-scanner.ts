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

const codexSummaryCache = new Map<string, { sig: string; value: DiscoveredNativeSession | null }>();

export interface ScanCodexOptions {
  codexDir?: string;
  concurrency?: number;
}

const CODEX_BOILERPLATE_PREFIXES = [
  "# AGENTS.md instructions",
  "<INSTRUCTIONS>",
  "<environment_context>",
  "<permissions instructions>",
];

function isCodexBoilerplate(text: string): boolean {
  const trimmed = text.trimStart();
  return CODEX_BOILERPLATE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function extractCodexContentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as Record<string, unknown>;
    if (
      (block["type"] === "input_text" ||
        block["type"] === "output_text" ||
        block["type"] === "text") &&
      typeof block["text"] === "string"
    ) {
      const t = block["text"].trim();
      if (t) parts.push(t);
    }
  }
  return parts.join("\n");
}

function summarizeCodexArguments(rawArgs: unknown): string {
  if (typeof rawArgs !== "string") return "";
  const trimmed = rawArgs.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    for (const key of ["cmd", "command", "path", "file_path", "query"]) {
      if (typeof parsed[key] === "string" && parsed[key].trim()) {
        return truncateText(parsed[key].trim(), 240).text;
      }
    }
  } catch {
    // Raw non-JSON string
  }
  return truncateText(trimmed, 240).text;
}

async function readCodexSessionIndexTitles(codexDir: string): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const indexPath = join(codexDir, "session_index.jsonl");
  try {
    await forEachJsonlLine(indexPath, (line) => {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
        const name =
          typeof obj["thread_name"] === "string"
            ? obj["thread_name"].trim()
            : typeof obj["title"] === "string"
              ? obj["title"].trim()
              : "";
        if (id && name) {
          titles.set(id, name);
        }
      } catch {
        // Ignore malformed index line
      }
    });
  } catch (error) {
    if (!isMissingFileError(error)) {
      // Non-fatal: fall back to prompt-derived titles
    }
  }
  return titles;
}

async function collectCodexActiveFiles(
  dir: string,
  depth: number,
  out: Array<{ path: string; mtime: Date; size: number }>,
  errors: Error[],
): Promise<void> {
  if (depth > 5) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (!isMissingFileError(error)) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
    return;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectCodexActiveFiles(fullPath, depth + 1, out, errors);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const st = await stat(fullPath);
        if (st.size > 0) {
          out.push({ path: fullPath, mtime: st.mtime, size: st.size });
        }
      } catch (error) {
        if (!isMissingFileError(error)) {
          errors.push(error instanceof Error ? error : new Error(String(error)));
        }
      }
    }
  }
}

async function parseCodexBaseSummary(
  filePath: string,
  mtime: Date,
  size: number,
): Promise<DiscoveredNativeSession | null> {
  const sig = `${mtime.getTime()}:${size}`;
  const cached = codexSummaryCache.get(filePath);
  if (cached && cached.sig === sig) {
    return cached.value ? { ...cached.value } : null;
  }

  const state = {
    nativeId: null as string | null,
    cwd: null as string | null,
    firstPrompt: null as string | null,
    lastPrompt: null as string | null,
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

    if (typeof record["timestamp"] === "string") {
      state.latestTimestamp = record["timestamp"];
    }

    const type = record["type"];
    const payload = record["payload"] as Record<string, unknown> | undefined;

    if (type === "session_meta" && payload) {
      const id =
        typeof payload["id"] === "string"
          ? payload["id"].trim()
          : typeof payload["session_id"] === "string"
            ? payload["session_id"].trim()
            : "";
      if (id) state.nativeId = id;
      if (!state.cwd && typeof payload["cwd"] === "string" && payload["cwd"].trim()) {
        state.cwd = payload["cwd"].trim();
      }
      return;
    }

    if (type === "turn_context" && payload && !state.cwd) {
      if (typeof payload["cwd"] === "string" && payload["cwd"].trim()) {
        state.cwd = payload["cwd"].trim();
      }
      return;
    }

    if (type === "response_item" && payload && payload["type"] === "message") {
      const role = payload["role"];
      if (role === "user") {
        const text = extractCodexContentText(payload["content"]);
        if (!text || isCodexBoilerplate(text)) return;
        state.messageCount += 1;
        if (!state.firstPrompt) state.firstPrompt = text;
        state.lastPrompt = text;
      } else if (role === "assistant") {
        const text = extractCodexContentText(payload["content"]);
        if (text) state.messageCount += 1;
      }
      return;
    }

    if (type === "event_msg" && payload && payload["type"] === "user_message") {
      const text = typeof payload["message"] === "string" ? payload["message"].trim() : "";
      if (text && !isCodexBoilerplate(text)) {
        if (!state.firstPrompt) state.firstPrompt = text;
        state.lastPrompt = text;
      }
    }
  };

  const lines = await readSummaryJsonlLines(filePath, size);
  for (const line of lines) {
    consumeLine(line);
  }

  // Fallback for large files where >64 KiB AGENTS.md boilerplate pushed the real prompt past head/tail.
  if (size > HEAD_TAIL_THRESHOLD_BYTES && (!state.cwd || !state.firstPrompt)) {
    await forEachJsonlLine(filePath, (line) => {
      consumeLine(line);
      if (state.cwd && state.firstPrompt) return false;
      return undefined;
    });
  }

  const resolvedId = state.nativeId ?? basename(filePath, ".jsonl");
  let result: DiscoveredNativeSession | null = null;
  if (
    state.cwd &&
    state.firstPrompt &&
    !state.firstPrompt.trimStart().startsWith(METADATA_GENERATION_PROMPT_PREFIX)
  ) {
    result = {
      provider: "codex",
      nativeId: resolvedId,
      cwd: state.cwd,
      title: deriveTitleFromPrompt(state.firstPrompt),
      firstPromptPreview: cleanPreviewLine(state.firstPrompt),
      lastPromptPreview: state.lastPrompt
        ? cleanPreviewLine(state.lastPrompt)
        : cleanPreviewLine(state.firstPrompt),
      messageCount: state.messageCount,
      updatedAt: toIsoTimestamp(state.latestTimestamp, mtime),
      sourcePath: filePath,
    };
  }
  codexSummaryCache.set(filePath, { sig, value: result ? { ...result } : null });
  return result;
}

async function parseCodexSummary(
  filePath: string,
  mtime: Date,
  size: number,
  indexTitles: ReadonlyMap<string, string>,
): Promise<DiscoveredNativeSession | null> {
  const base = await parseCodexBaseSummary(filePath, mtime, size);
  if (!base) return null;
  const indexedTitle = indexTitles.get(base.nativeId);
  return indexedTitle ? { ...base, title: cleanPreviewLine(indexedTitle, 140) } : base;
}

export async function scanCodexSessions(
  options: ScanCodexOptions = {},
): Promise<DiscoveredNativeSession[]> {
  const codexDir = options.codexDir ?? process.env["CODEX_HOME"] ?? join(homedir(), ".codex");
  // Scan ONLY active sessions directory; explicitly exclude `archived_sessions`.
  const sessionsRoot = join(codexDir, "sessions");

  try {
    await stat(sessionsRoot);
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }

  const candidateFiles: Array<{ path: string; mtime: Date; size: number }> = [];
  const dirErrors: Error[] = [];
  await collectCodexActiveFiles(sessionsRoot, 0, candidateFiles, dirErrors);

  if (candidateFiles.length === 0 && dirErrors.length > 0) {
    throw new AggregateError(
      dirErrors,
      `Failed to read Codex sessions directory: ${dirErrors[0]!.message}`,
    );
  }

  candidateFiles.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
  const indexTitles = await readCodexSessionIndexTitles(codexDir);

  const fileErrors: Error[] = [];
  const parsed = await mapWithConcurrency(
    candidateFiles,
    options.concurrency ?? DEFAULT_SCAN_CONCURRENCY,
    async (candidate) => {
      try {
        return await parseCodexSummary(candidate.path, candidate.mtime, candidate.size, indexTitles);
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
      `Failed to read Codex session files: ${fileErrors[0]!.message}`,
    );
  }

  pruneSummaryCache(codexSummaryCache, new Set(candidateFiles.map((c) => c.path)));
  return dedupeAndSortSessions(parsed);
}

export async function extractCodexTranscript(
  filePath: string,
  meta: { sessionId: string; nativeId: string },
): Promise<SessionTranscript> {
  const collector = new BoundedTranscriptCollector();
  let pendingToolCalls: TranscriptToolCall[] = [];
  let seq = 0;

  await forEachJsonlLine(filePath, (line) => {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const ts =
      typeof record["timestamp"] === "string" && !Number.isNaN(Date.parse(record["timestamp"]))
        ? new Date(Date.parse(record["timestamp"])).toISOString()
        : undefined;
    const payload = record["payload"] as Record<string, unknown> | undefined;
    if (record["type"] !== "response_item" || !payload) return;

    if (payload["type"] === "function_call" || payload["type"] === "custom_tool_call") {
      const name = typeof payload["name"] === "string" ? payload["name"] : "tool_call";
      pendingToolCalls.push({
        id:
          typeof payload["call_id"] === "string" && payload["call_id"].length > 0
            ? payload["call_id"]
            : `codex-tc-${seq++}`,
        name,
        status: "done",
        summary: summarizeCodexArguments(payload["arguments"] ?? payload["input"]),
      });
      return;
    }

    if (payload["type"] === "message") {
      const role = payload["role"];
      if (role === "user") {
        const text = extractCodexContentText(payload["content"]);
        if (!text || isCodexBoilerplate(text)) return;
        if (pendingToolCalls.length > 0) {
          collector.push({
            id: `codex-tools-${seq++}`,
            role: "assistant",
            text: "(Tool execution)",
            ...(ts ? { timestamp: ts } : {}),
            toolCalls: pendingToolCalls,
          });
          pendingToolCalls = [];
        }
        collector.push({
          id: typeof payload["id"] === "string" ? payload["id"] : `codex-u-${seq++}`,
          role: "user",
          text,
          ...(ts ? { timestamp: ts } : {}),
          toolCalls: [],
        });
      } else if (role === "assistant") {
        const text = extractCodexContentText(payload["content"]);
        if (!text && pendingToolCalls.length === 0) return;
        collector.push({
          id: typeof payload["id"] === "string" ? payload["id"] : `codex-a-${seq++}`,
          role: "assistant",
          text: text || "(Tool execution)",
          ...(ts ? { timestamp: ts } : {}),
          toolCalls: pendingToolCalls,
        });
        pendingToolCalls = [];
      }
    }
  });

  if (pendingToolCalls.length > 0) {
    collector.push({
      id: `codex-tools-tail-${seq++}`,
      role: "assistant",
      text: "(Tool execution)",
      toolCalls: pendingToolCalls,
    });
  }

  const capped = collector.result();
  return {
    sessionId: meta.sessionId,
    provider: "codex",
    nativeId: meta.nativeId,
    messages: capped.messages,
    truncated: capped.truncated,
    totalMessages: capped.totalMessages,
    extractedAt: new Date().toISOString(),
  };
}
