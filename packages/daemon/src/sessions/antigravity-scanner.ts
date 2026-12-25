import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionTranscript, TranscriptToolCall } from "@gomsoon/protocol";
import { isPathInsideDir } from "./path-utils.js";
import {
  BoundedTranscriptCollector,
  METADATA_GENERATION_PROMPT_PREFIX,
  cleanPreviewLine,
  deriveTitleFromPrompt,
  forEachJsonlLine,
  isMissingFileError,
  toIsoTimestamp,
  truncateText,
  type DiscoveredNativeSession,
} from "./types.js";

export interface ScanAntigravityOptions {
  geminiDir?: string;
}

interface AntigravitySummaryJson {
  ID?: string;
  Title?: string;
  Preview?: string;
  NumSteps?: number;
  UpdatedAt?: string;
  WorkspaceURIs?: string[];
  Archived?: boolean;
  Internal?: boolean;
  Bot?: boolean;
}

interface AntigravityConversationEntry {
  summary?: AntigravitySummaryJson;
  is_internal?: boolean;
  last_modified_time?: string;
}

function decodeWorkspaceUri(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return trimmed.startsWith("/") ? trimmed : null;
}

const OPEN_USER_REQUEST = "<USER_REQUEST>";
const CLOSE_USER_REQUEST = "</USER_REQUEST>";
const TRAILING_TAG_OPEN_RE = /^<([A-Z][A-Z0-9_]*)>/;

function isTrailingMetadataBlocks(rest: string): boolean {
  let pos = 0;
  const len = rest.length;
  while (pos < len) {
    while (pos < len && /\s/.test(rest[pos]!)) pos += 1;
    if (pos >= len) break;
    const openMatch = TRAILING_TAG_OPEN_RE.exec(rest.slice(pos));
    if (!openMatch) return false;
    const tag = openMatch[1]!;
    const openToken = `<${tag}>`;
    const closeToken = `</${tag}>`;
    pos += openToken.length;
    let depth = 1;
    while (depth > 0) {
      const nextOpen = rest.indexOf(openToken, pos);
      const nextClose = rest.indexOf(closeToken, pos);
      if (nextClose === -1) return false;
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth += 1;
        pos = nextOpen + openToken.length;
      } else {
        depth -= 1;
        pos = nextClose + closeToken.length;
      }
    }
  }
  return true;
}

export function stripUserRequestWrapper(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(OPEN_USER_REQUEST)) return trimmed;

  let searchEnd = trimmed.length;
  while (searchEnd > OPEN_USER_REQUEST.length) {
    const closeIdx = trimmed.lastIndexOf(CLOSE_USER_REQUEST, searchEnd - 1);
    if (closeIdx < OPEN_USER_REQUEST.length) break;
    const rest = trimmed.slice(closeIdx + CLOSE_USER_REQUEST.length);
    if (isTrailingMetadataBlocks(rest)) {
      return trimmed.slice(OPEN_USER_REQUEST.length, closeIdx).trim();
    }
    searchEnd = closeIdx;
  }
  return trimmed;
}

function extractAntigravityToolName(record: Record<string, unknown>): string {
  for (const key of ["tool_name", "toolName", "name", "type"]) {
    if (typeof record[key] === "string" && record[key].trim().length > 0) {
      return record[key].trim();
    }
  }
  return "tool_call";
}

function isAntigravityToolStep(type: string): boolean {
  const upper = type.toUpperCase();
  return (
    upper.includes("TOOL") ||
    upper.includes("COMMAND") ||
    upper.includes("CODE_ACTION") ||
    upper.includes("VIEW_FILE") ||
    upper.includes("SEARCH")
  );
}

export async function scanAntigravitySessions(
  options: ScanAntigravityOptions = {},
): Promise<DiscoveredNativeSession[]> {
  const geminiDir = options.geminiDir ?? join(homedir(), ".gemini");
  const agRoot = join(geminiDir, "antigravity-cli");
  const metaPath = join(agRoot, "cache", "conversation_metadata.json");

  let raw: string;
  let mtime: Date;
  try {
    const [content, st] = await Promise.all([readFile(metaPath, "utf8"), stat(metaPath)]);
    raw = content;
    mtime = st.mtime;
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }

  let parsed: { conversations?: Record<string, AntigravityConversationEntry> };
  try {
    parsed = JSON.parse(raw) as {
      conversations?: Record<string, AntigravityConversationEntry>;
    };
  } catch (error) {
    throw new Error(
      `Invalid Antigravity conversation_metadata.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const conversations = parsed.conversations;
  if (!conversations || typeof conversations !== "object") {
    return [];
  }

  const results: DiscoveredNativeSession[] = [];
  for (const [key, entry] of Object.entries(conversations)) {
    if (!entry || typeof entry !== "object") continue;
    const summary = entry.summary;
    if (!summary || typeof summary !== "object") continue;

    // Exclude archived, internal, bot, and empty conversations.
    if (entry.is_internal === true || summary.Internal === true || summary.Archived === true) {
      continue;
    }
    if (summary.Bot === true) continue;

    const nativeId = (summary.ID ?? key).trim();
    if (!nativeId) continue;

    const rawTitle = (summary.Title ?? "").trim();
    const rawPreview = (summary.Preview ?? "").trim();
    const numSteps = typeof summary.NumSteps === "number" ? summary.NumSteps : 0;
    if (!rawTitle && !rawPreview && numSteps === 0) continue;
    if (rawPreview.trimStart().startsWith(METADATA_GENERATION_PROMPT_PREFIX)) continue;

    const uris = Array.isArray(summary.WorkspaceURIs) ? summary.WorkspaceURIs : [];
    let cwd: string | null = null;
    for (const uri of uris) {
      if (typeof uri !== "string") continue;
      const decoded = decodeWorkspaceUri(uri);
      if (decoded) {
        cwd = decoded;
        break;
      }
    }
    if (!cwd) continue;

    const title = rawTitle
      ? cleanPreviewLine(rawTitle, 140)
      : deriveTitleFromPrompt(rawPreview || nativeId);
    const preview = rawPreview ? cleanPreviewLine(rawPreview) : title;
    const brainRoot = join(agRoot, "brain");
    const safeNativeId = /^[a-zA-Z0-9._-]{1,128}$/.test(nativeId) && nativeId !== "." && nativeId !== "..";
    const candidateTranscriptPath = safeNativeId
      ? join(brainRoot, nativeId, ".system_generated", "logs", "transcript.jsonl")
      : undefined;
    const transcriptPath =
      candidateTranscriptPath && isPathInsideDir(brainRoot, candidateTranscriptPath)
        ? candidateTranscriptPath
        : undefined;

    results.push({
      provider: "antigravity",
      nativeId,
      cwd,
      title,
      firstPromptPreview: preview,
      lastPromptPreview: preview,
      messageCount: numSteps,
      updatedAt: toIsoTimestamp(summary.UpdatedAt ?? entry.last_modified_time, mtime),
      sourcePath: metaPath,
      ...(transcriptPath ? { transcriptPath } : {}),
    });
  }

  return results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export async function extractAntigravityTranscript(
  session: DiscoveredNativeSession,
  meta: { sessionId: string },
): Promise<SessionTranscript> {
  const collector = new BoundedTranscriptCollector();
  let pendingToolCalls: TranscriptToolCall[] = [];
  let seq = 0;

  const transcriptPath = session.transcriptPath;
  if (transcriptPath) {
    try {
      await forEachJsonlLine(transcriptPath, (line) => {
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }

        const type = typeof record["type"] === "string" ? record["type"] : "";
        const ts =
          typeof record["created_at"] === "string" &&
          !Number.isNaN(Date.parse(record["created_at"]))
            ? new Date(Date.parse(record["created_at"])).toISOString()
            : undefined;
        const stepId =
          record["step_index"] !== undefined
            ? `ag-step-${String(record["step_index"])}`
            : `ag-${seq++}`;

        if (type === "USER_INPUT") {
          const rawContent = typeof record["content"] === "string" ? record["content"] : "";
          const text = stripUserRequestWrapper(rawContent);
          if (!text) return;
          if (pendingToolCalls.length > 0) {
            collector.push({
              id: `ag-tools-${seq++}`,
              role: "assistant",
              text: "(Tool execution)",
              ...(ts ? { timestamp: ts } : {}),
              toolCalls: pendingToolCalls,
            });
            pendingToolCalls = [];
          }
          collector.push({
            id: stepId,
            role: "user",
            text,
            ...(ts ? { timestamp: ts } : {}),
            toolCalls: [],
          });
          return;
        }

        if (type === "PLANNER_RESPONSE") {
          const text = typeof record["content"] === "string" ? record["content"].trim() : "";
          if (!text && pendingToolCalls.length === 0) return;
          collector.push({
            id: stepId,
            role: "assistant",
            text: text || "(Tool execution)",
            ...(ts ? { timestamp: ts } : {}),
            toolCalls: pendingToolCalls,
          });
          pendingToolCalls = [];
          return;
        }

        if (isAntigravityToolStep(type)) {
          const statusRaw =
            typeof record["status"] === "string" ? record["status"].toUpperCase() : "DONE";
          const status: TranscriptToolCall["status"] =
            statusRaw.includes("ERROR") || statusRaw.includes("FAIL")
              ? "error"
              : statusRaw.includes("RUN") || statusRaw.includes("PEND")
                ? "pending"
                : "done";
          const rawSummary =
            typeof record["content"] === "string"
              ? record["content"]
              : typeof record["summary"] === "string"
                ? record["summary"]
                : "";
          pendingToolCalls.push({
            id: stepId,
            name: extractAntigravityToolName(record),
            status,
            summary: truncateText(rawSummary.trim(), 240).text,
          });
        }
      });
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
  }

  if (pendingToolCalls.length > 0) {
    collector.push({
      id: `ag-tools-tail-${seq++}`,
      role: "assistant",
      text: "(Tool execution)",
      toolCalls: pendingToolCalls,
    });
  }

  // Fallback when brain transcript.jsonl does not exist for an older conversation.
  if (collector.length === 0 && session.firstPromptPreview) {
    collector.push({
      id: "ag-preview-0",
      role: "user",
      text: session.firstPromptPreview,
      timestamp: session.updatedAt,
      toolCalls: [],
    });
  }

  const capped = collector.result();
  return {
    sessionId: meta.sessionId,
    provider: "antigravity",
    nativeId: session.nativeId,
    messages: capped.messages,
    truncated: capped.truncated,
    totalMessages: capped.totalMessages,
    extractedAt: new Date().toISOString(),
  };
}
