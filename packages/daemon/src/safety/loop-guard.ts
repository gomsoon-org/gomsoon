/**
 * Configurable runaway loop breaker.
 *
 * Tracks consecutive identical failing tool invocations per chat session, normalizing volatile
 * error tokens (timestamps, PIDs, UUIDs, ANSI escapes) while distinguishing different tools,
 * commands, or error causes. Deduplicates repeated status updates for the same toolCall.id.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  maskSecrets,
  type ChatToolCall,
  type LoopGuardConfig,
  type LoopPauseState,
} from "@gomsoon/protocol";

const MAX_SEEN_IDS = 512;
const MAX_ERROR_SNIPPET_CHARS = 220;
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;

function normalizeVolatileText(raw: string): string {
  return raw
    .replace(ANSI_PATTERN, "")
    // ISO 8601 timestamps
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<ts>")
    // UUIDs
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    // Process IDs
    .replace(/\bpid[=:\s]+\d+\b/gi, "pid=<pid>")
    // Hex memory addresses
    .replace(/\b0x[0-9a-f]{6,}\b/gi, "<hex>")
    .replace(/\s+/g, " ")
    .trim();
}

function canonicalizeInput(input: string | undefined, summary: string | undefined): string {
  const source = (input ?? summary ?? "").trim();
  if (!source) return "";
  try {
    const parsed = JSON.parse(source);
    if (parsed && typeof parsed === "object") {
      return stableJson(parsed);
    }
  } catch {
    // Plain text input
  }
  return source.replace(/\s+/g, " ").trim();
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function extractErrorSnippet(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const cleaned = maskSecrets(output.replace(ANSI_PATTERN, "")).trim();
  if (!cleaned) return undefined;
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const picked =
    lines.find((l) => /\b(error|err|failed|econnrefused|enoent|eacces|exception|exit)\b/i.test(l)) ??
    lines[0] ??
    "";
  return picked.length > MAX_ERROR_SNIPPET_CHARS
    ? `${picked.slice(0, MAX_ERROR_SNIPPET_CHARS - 1)}…`
    : picked;
}

/**
 * Computes a stable SHA-256 fingerprint for a failing tool call so repeated identical failures
 * collapse to the same key even when timestamps, UUIDs, PIDs, or colors differ.
 */
export function computeToolFailureFingerprint(
  toolCall: Pick<ChatToolCall, "name" | "kind" | "input" | "summary" | "output">,
): string {
  const name = toolCall.name.trim().toLowerCase();
  const inputSig = canonicalizeInput(toolCall.input, toolCall.summary);
  const errorCore = normalizeVolatileText(toolCall.output ?? "").slice(0, 600);
  return createHash("sha256")
    .update(`${name}\0${toolCall.kind ?? ""}\0${inputSig}\0${errorCore}`)
    .digest("hex");
}

export class LoopGuardTracker {
  private activeFingerprint: string | null = null;
  private consecutiveFailures = 0;
  private readonly seenFinalIds = new Set<string>();

  get count(): number {
    return this.consecutiveFailures;
  }

  reset(): void {
    this.activeFingerprint = null;
    this.consecutiveFailures = 0;
  }

  /**
   * Observes a tool call upsert. Returns a `LoopPauseState` when the consecutive failure threshold
   * is reached while enabled, or `null` otherwise.
   */
  observe(
    toolCall: Pick<ChatToolCall, "id" | "name" | "kind" | "status" | "summary" | "input" | "output">,
    config: LoopGuardConfig,
  ): LoopPauseState | null {
    if (toolCall.status === "pending" || toolCall.status === "running") {
      return null;
    }

    // Deduplicate multiple upserts for an already-finalized call ID
    if (this.seenFinalIds.has(toolCall.id)) {
      return null;
    }
    this.recordFinalId(toolCall.id);

    if (toolCall.status === "done") {
      this.activeFingerprint = null;
      this.consecutiveFailures = 0;
      return null;
    }

    // status === "error"
    const fingerprint = computeToolFailureFingerprint(toolCall);
    if (this.activeFingerprint === fingerprint) {
      this.consecutiveFailures += 1;
    } else {
      this.activeFingerprint = fingerprint;
      this.consecutiveFailures = 1;
    }

    const threshold = Math.max(2, config.maxConsecutiveFailures);
    if (!config.enabled || this.consecutiveFailures < threshold) {
      return null;
    }

    const command =
      toolCall.kind === "command"
        ? (toolCall.summary || toolCall.input)?.trim()
        : undefined;

    return {
      id: `loop-${randomUUID()}`,
      toolName: toolCall.name,
      ...(toolCall.kind ? { toolCategory: toolCall.kind } : {}),
      ...(command ? { command: maskSecrets(command).slice(0, 240) } : {}),
      ...(toolCall.summary ? { summary: maskSecrets(toolCall.summary).slice(0, 240) } : {}),
      ...(extractErrorSnippet(toolCall.output)
        ? { errorSnippet: extractErrorSnippet(toolCall.output) }
        : {}),
      consecutiveFailures: this.consecutiveFailures,
      threshold,
      pausedAt: new Date().toISOString(),
    };
  }

  private recordFinalId(id: string): void {
    this.seenFinalIds.add(id);
    if (this.seenFinalIds.size > MAX_SEEN_IDS) {
      const oldest = this.seenFinalIds.values().next().value;
      if (oldest !== undefined) this.seenFinalIds.delete(oldest);
    }
  }
}
