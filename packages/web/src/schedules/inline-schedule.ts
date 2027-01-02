/** Extracts created or updated schedules from assistant tool calls for inline chat cards. */
import type { ChatToolCall, ScheduleKind, ScheduleStatus } from "@gomsoon/protocol";

const SCHEDULE_MUTATION_TOOL = /(^|[/:_])(create_schedule|update_schedule)$/i;
const CODEX_MCP_TOOL = /^mcp[_]?tool[_]?call$/i;
const EMBEDDED_SCHEDULE_TOOL = /\b(create_schedule|update_schedule)\b/i;

export interface InlineScheduleSnapshot {
  id: string;
  kind: ScheduleKind;
  name: string | null;
  prompt: string | null;
  cron: string | null;
  runAt: string | null;
  timeZone: string;
  status: ScheduleStatus;
  nextRunAt: string | null;
  running: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tryParseJson(raw?: string): unknown {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function unwrapMcpPayload(parsed: unknown): Record<string, unknown> | null {
  if (Array.isArray(parsed)) {
    for (const block of parsed) {
      if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
        const inner = unwrapMcpPayload(tryParseJson(block["text"]));
        if (inner) return inner;
      }
    }
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (isRecord(parsed["structuredContent"])) return parsed["structuredContent"];
  if (isRecord(parsed["schedule"])) return parsed;
  if (Array.isArray(parsed["content"])) {
    const inner = unwrapMcpPayload(parsed["content"]);
    if (inner) return inner;
  }
  return parsed;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isScheduleMutationCall(
  call: Pick<ChatToolCall, "name" | "summary" | "input">,
): boolean {
  const name = call.name.trim();
  if (SCHEDULE_MUTATION_TOOL.test(name)) return true;
  if (!CODEX_MCP_TOOL.test(name)) return false;
  if (call.summary && EMBEDDED_SCHEDULE_TOOL.test(call.summary)) return true;
  if (call.input && EMBEDDED_SCHEDULE_TOOL.test(call.input)) return true;
  return false;
}

function parseSnapshot(
  call: Pick<ChatToolCall, "name" | "status" | "summary" | "input" | "output">,
): InlineScheduleSnapshot | null {
  if (call.status === "error") return null;
  if (!isScheduleMutationCall(call)) return null;

  const outObj = unwrapMcpPayload(tryParseJson(call.output));
  const inParsed = tryParseJson(call.input);
  const inObj = isRecord(inParsed)
    ? isRecord(inParsed["arguments"])
      ? inParsed["arguments"]
      : inParsed
    : null;
  const rawSchedule =
    outObj && isRecord(outObj["schedule"]) ? outObj["schedule"] : outObj;

  let id = strOrNull(rawSchedule?.["id"]);
  if (!id && call.output) {
    const idMatch = call.output.match(/\\?"id\\?"\s*:\s*\\?"(sch-[a-f0-9]+)\\?"/);
    id = idMatch?.[1] ?? null;
  }
  if (!id) return null;

  const cron = strOrNull(rawSchedule?.["cron"]) ?? strOrNull(inObj?.["cron"]);
  const runAt = strOrNull(rawSchedule?.["runAt"]);
  const nextRunAt = strOrNull(rawSchedule?.["nextRunAt"]) ?? runAt;
  const kindRaw = rawSchedule?.["kind"];
  const kind: ScheduleKind =
    kindRaw === "once" || kindRaw === "cron"
      ? kindRaw
      : cron
        ? "cron"
        : "once";
  const statusRaw = rawSchedule?.["status"];
  const status: ScheduleStatus =
    statusRaw === "active" ||
    statusRaw === "paused" ||
    statusRaw === "completed" ||
    statusRaw === "canceled"
      ? statusRaw
      : "active";

  return {
    id,
    kind,
    name: strOrNull(rawSchedule?.["name"]) ?? strOrNull(inObj?.["name"]),
    prompt: strOrNull(rawSchedule?.["prompt"]) ?? strOrNull(inObj?.["prompt"]),
    cron,
    runAt,
    timeZone:
      strOrNull(rawSchedule?.["timeZone"]) ??
      strOrNull(inObj?.["timeZone"]) ??
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    status,
    nextRunAt,
    running: Boolean(rawSchedule?.["running"]),
  };
}

/**
 * Returns one inline schedule snapshot per distinct schedule ID created or updated in `calls`,
 * preserving appearance order and keeping the latest tool call's snapshot when the same ID
 * appears more than once in the same message.
 */
export function extractInlineSchedules(
  calls: readonly Pick<ChatToolCall, "name" | "status" | "summary" | "input" | "output">[],
): InlineScheduleSnapshot[] {
  const byId = new Map<string, InlineScheduleSnapshot>();
  for (const call of calls) {
    const snap = parseSnapshot(call);
    if (!snap) continue;
    const prev = byId.get(snap.id);
    byId.set(snap.id, prev ? { ...prev, ...snap, prompt: snap.prompt ?? prev.prompt } : snap);
  }
  return [...byId.values()];
}
