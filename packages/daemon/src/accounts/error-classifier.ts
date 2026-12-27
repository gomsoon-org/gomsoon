import type { ProviderId } from "@gomsoon/protocol";
import {
  AGY_RESET_SLACK_MS,
  formatAgyVerificationError,
  isAgySignedOut,
  isAgyVerificationRequired,
  readAgyQuota,
} from "../providers/antigravity.js";
import { isRecord } from "../providers/launch-config.js";

export const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000; // Fixed 1-hour fallback when reset time is missing
const MAX_PARSED_COOLDOWN_MS = 35 * 24 * 60 * 60 * 1000; // Guard against corrupted far-future timestamps

export type ClassifiedErrorKind =
  | "quota_exhausted"
  | "auth_expired"
  | "transient_error"
  | "fatal_error";

export interface ClassifiedProviderError {
  kind: ClassifiedErrorKind;
  message: string;
  resetAt?: string;
  source: string;
}

export interface ClaudeFailureDetails {
  rateLimitInfo?: {
    status?: string;
    resetsAt?: number | string | null;
  };
  assistantError?: string;
  resultApiErrorStatus?: number;
  resultTerminalReason?: string;
  apiRetryUsageLimit?: {
    resetsAt?: number | string | null;
  };
}

export interface CodexFailureDetails {
  codexErrorInfo?: unknown;
  resetsAt?: number | string | null;
  rpcErrorCode?: number;
  execEventType?: "error" | "turn.failed";
}

export interface GeminiFailureDetails {
  acpErrorCode?: number;
  acpErrorData?: unknown;
  streamJsonError?: string;
  stderrJsonCode?: number;
  stderrJsonStatus?: string;
}

export interface ProviderFailureSignal {
  provider: ProviderId;
  message?: string;
  stderr?: string;
  exitCode?: number | null;
  claude?: ClaudeFailureDetails;
  codex?: CodexFailureDetails;
  gemini?: GeminiFailureDetails;
  now?: Date;
}

const MONTH_INDEX: Readonly<Record<string, number>> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function normalizeQuotes(text: string): string {
  return text.replace(/[\u2018\u2019\u201B\u2032]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

function toIsoIfValidFuture(ms: number, nowMs: number): string | undefined {
  if (!Number.isFinite(ms)) return undefined;
  if (ms <= nowMs) return undefined;
  if (ms - nowMs > MAX_PARSED_COOLDOWN_MS) return undefined;
  return new Date(ms).toISOString();
}

function parseEpochOrIsoValue(raw: number | string | null | undefined): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Unix seconds (< 1e12) vs milliseconds (>= 1e12)
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return null;
}

function parseDurationMs(text: string, allowBare = false): number | null {
  const unitSpec =
    "(?:(\\d+)\\s*d(?:ays?)?(?![a-z])(?:\\s*,?\\s*(?:and\\s+)?)?)?" +
    "(?:(\\d+)\\s*h(?:ours?|rs?)?(?![a-z])(?:\\s*,?\\s*(?:and\\s+)?)?)?" +
    "(?:(\\d+)\\s*m(?:in(?:ute)?s?)?(?!s\\b|[a-z])(?:\\s*,?\\s*(?:and\\s+)?)?)?" +
    "(?:(\\d+(?:\\.\\d+)?)\\s*s(?:ec(?:ond)?s?)?(?![a-z]))?";
  const prefixedRe = new RegExp(
    `(?:reset(?:s)?\\s+(?:after|in)|retry\\s+(?:after|in)|try\\s+again\\s+in|wait)\\s+${unitSpec}`,
    "i",
  );
  const match =
    prefixedRe.exec(text) ??
    (allowBare ? new RegExp(`^${unitSpec}$`, "i").exec(text.trim()) : null);
  if (match) {
    const days = Number(match[1] ?? 0);
    const hours = Number(match[2] ?? 0);
    const mins = Number(match[3] ?? 0);
    const secs = Number(match[4] ?? 0);
    const totalMs = Math.round((((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000);
    if (totalMs > 0) return totalMs;
  }
  return null;
}

function to24Hour(hour: number, meridiem?: string): number | null {
  if (!Number.isInteger(hour)) return null;
  if (!meridiem) {
    return hour >= 0 && hour <= 23 ? hour : null;
  }
  if (hour < 1 || hour > 12) return null;
  const lower = meridiem.toLowerCase();
  if (lower === "am") return hour === 12 ? 0 : hour;
  if (lower === "pm") return hour === 12 ? 12 : hour + 12;
  return null;
}

export function readResetsAt(
  record: Record<string, unknown> | null | undefined,
): number | string | null | undefined {
  if (!record) return undefined;
  const val = record["resets_at"] ?? record["resetsAt"];
  if (typeof val === "number" || typeof val === "string" || val === null) {
    return val;
  }
  return undefined;
}

function getDatePartsInTimeZone(
  date: Date,
  tzName: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } | null {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: tzName,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = dtf.formatToParts(date);
    const getPart = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return {
      year: getPart("year"),
      month: getPart("month") - 1,
      day: getPart("day"),
      hour: getPart("hour") % 24,
      minute: getPart("minute"),
      second: getPart("second"),
    };
  } catch {
    return null;
  }
}

function resolveTimeZoneTimestamp(
  year: number,
  monthZeroBased: number,
  day: number,
  hour24: number,
  minute: number,
  tzName: string | undefined,
): number | null {
  if (!tzName) {
    return new Date(year, monthZeroBased, day, hour24, minute, 0, 0).getTime();
  }
  const trimmedTz = tzName.trim();
  const upper = trimmedTz.toUpperCase();
  if (upper === "UTC" || upper === "GMT" || upper === "Z") {
    return Date.UTC(year, monthZeroBased, day, hour24, minute, 0, 0);
  }
  // Two-pass offset refinement handles DST transitions accurately for IANA timezones.
  const targetNaiveUtc = Date.UTC(year, monthZeroBased, day, hour24, minute, 0, 0);
  let guess = targetNaiveUtc;
  for (let pass = 0; pass < 2; pass += 1) {
    const observed = getDatePartsInTimeZone(new Date(guess), trimmedTz);
    if (!observed) return null;
    const observedAsUtc = Date.UTC(
      observed.year,
      observed.month,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    );
    const diffMs = observedAsUtc - targetNaiveUtc;
    if (diffMs === 0) return guess;
    guess -= diffMs;
  }
  return guess;
}

function resolveBaseDateInTimeZone(
  now: Date,
  tzName: string | undefined,
): { year: number; month: number; day: number } | null {
  if (!tzName) {
    return { year: now.getFullYear(), month: now.getMonth(), day: now.getDate() };
  }
  const upper = tzName.trim().toUpperCase();
  if (upper === "UTC" || upper === "GMT" || upper === "Z") {
    return { year: now.getUTCFullYear(), month: now.getUTCMonth(), day: now.getUTCDate() };
  }
  const parts = getDatePartsInTimeZone(now, tzName.trim());
  if (!parts) return null;
  return { year: parts.year, month: parts.month, day: parts.day };
}

export function parseResetTimestamp(
  raw: number | string | null | undefined,
  now: Date = new Date(),
): string | undefined {
  const nowMs = now.getTime();
  if (raw === null || raw === undefined) return undefined;

  if (typeof raw === "number") {
    const ms = parseEpochOrIsoValue(raw);
    return ms !== null ? toIsoIfValidFuture(ms, nowMs) : undefined;
  }

  const normalized = normalizeQuotes(raw).trim();
  if (!normalized) return undefined;

  // 1. Direct numeric epoch or pure ISO string
  if (/^\d+(?:\.\d+)?$/.test(normalized) || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(normalized)) {
    const ms = parseEpochOrIsoValue(normalized);
    if (ms !== null) return toIsoIfValidFuture(ms, nowMs);
  }

  // 2. Embedded ISO 8601 timestamp
  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(
    normalized,
  );
  if (isoMatch?.[1]) {
    const ms = Date.parse(isoMatch[1]);
    if (!Number.isNaN(ms)) {
      const iso = toIsoIfValidFuture(ms, nowMs);
      if (iso) return iso;
    }
  }

  // 3. Relative duration ("reset after 1h30m", "try again in 2 hours and 30 minutes", "retry after 90s")
  const durationMs = parseDurationMs(normalized);
  if (durationMs !== null) {
    return toIsoIfValidFuture(nowMs + durationMs, nowMs);
  }

  // 4. Date + explicit time (must include :MM or am/pm so bare dates like "Dec 24, 2026" never backtrack into an hour)
  const dateAndTimeRe =
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:,?\s*(?:at\s+)?|\s+)(?:(\d{1,2}):(\d{2})(?:\s*(am|pm))?|(\d{1,2})\s*(am|pm))\b(?:\s*(?:\(([A-Za-z0-9_/+.-]+)\)|(UTC|GMT|Z)\b))?/i;
  const dtMatch = dateAndTimeRe.exec(normalized);
  if (dtMatch) {
    const monthIdx = MONTH_INDEX[dtMatch[1]!.toLowerCase()];
    const day = Number(dtMatch[2]);
    const explicitYear = dtMatch[3] ? Number(dtMatch[3]) : null;
    const rawHour = dtMatch[4] !== undefined ? Number(dtMatch[4]) : Number(dtMatch[7]);
    const minute = dtMatch[5] !== undefined ? Number(dtMatch[5]) : 0;
    const meridiem = dtMatch[6] ?? dtMatch[8];
    const hour24 = to24Hour(rawHour, meridiem);
    const tzName = dtMatch[9] ?? dtMatch[10];
    if (
      monthIdx !== undefined &&
      day >= 1 &&
      day <= 31 &&
      hour24 !== null &&
      minute >= 0 &&
      minute <= 59
    ) {
      const baseDate = resolveBaseDateInTimeZone(now, tzName);
      if (baseDate) {
        const baseYear = explicitYear ?? baseDate.year;
        let ts = resolveTimeZoneTimestamp(baseYear, monthIdx, day, hour24, minute, tzName);
        if (ts !== null && explicitYear === null && ts <= nowMs) {
          ts = resolveTimeZoneTimestamp(baseYear + 1, monthIdx, day, hour24, minute, tzName);
        }
        if (ts !== null) {
          const iso = toIsoIfValidFuture(ts, nowMs);
          if (iso) return iso;
        }
      }
    }
  }

  // 5. Wall-clock time only (prefixed e.g. "resets 5pm (UTC)", "resets 5:00 PM UTC",
  //    or bare structured value e.g. "7am (Australia/Melbourne)", "17:00 (UTC)")
  const prefixedTimeRe =
    /(?:resets?(?:\s+at)?|try\s+again\s+at|available\s+at|until)\s+(?:(\d{1,2}):(\d{2})(?:\s*(am|pm))?|(\d{1,2})\s*(am|pm))\b(?:\s*(?:\(([A-Za-z0-9_/+.-]+)\)|(UTC|GMT|Z)\b))?/i;
  const bareTimeRe =
    /^(?:(\d{1,2}):(\d{2})(?:\s*(am|pm))?|(\d{1,2})\s*(am|pm))(?:\s*(?:\(([A-Za-z0-9_/+.-]+)\)|(UTC|GMT|Z)))?$/i;
  const timeMatch = prefixedTimeRe.exec(normalized) ?? bareTimeRe.exec(normalized);
  if (timeMatch) {
    const rawHour = timeMatch[1] !== undefined ? Number(timeMatch[1]) : Number(timeMatch[4]);
    const minute = timeMatch[2] !== undefined ? Number(timeMatch[2]) : 0;
    const meridiem = timeMatch[3] ?? timeMatch[5];
    const tzName = timeMatch[6] ?? timeMatch[7];
    const hour24 = to24Hour(rawHour, meridiem);
    if (hour24 !== null && minute >= 0 && minute <= 59) {
      const baseDate = resolveBaseDateInTimeZone(now, tzName);
      if (baseDate) {
        let ts = resolveTimeZoneTimestamp(
          baseDate.year,
          baseDate.month,
          baseDate.day,
          hour24,
          minute,
          tzName,
        );
        if (ts !== null && ts <= nowMs) {
          ts = resolveTimeZoneTimestamp(
            baseDate.year,
            baseDate.month,
            baseDate.day + 1,
            hour24,
            minute,
            tzName,
          );
        }
        if (ts !== null) {
          const iso = toIsoIfValidFuture(ts, nowMs);
          if (iso) return iso;
        }
      }
    }
  }

  return undefined;
}

export function computeCooldownUntil(
  resetAt: string | undefined,
  nowMs: number,
  defaultCooldownMs: number = DEFAULT_COOLDOWN_MS,
): string {
  if (resetAt) {
    const parsed = Date.parse(resetAt);
    const valid = toIsoIfValidFuture(parsed, nowMs);
    if (valid) return valid;
  }
  return new Date(nowMs + defaultCooldownMs).toISOString();
}

// Explicit OAuth token expiry/revocation errors that often arrive with HTTP 400 Bad Request (RFC 6749).
// Restrict token phrase matching to wire codes (`invalid_token`/`invalid-token`) or auth-qualified phrases
// so generic parse/validation errors ("400 Bad Request: invalid token count", "Invalid token '<'") stay fatal.
const OAUTH_EXPIRED_RE =
  /\b(?:invalid[_\s-]?grant|token[_-]expired|invalid[_-]token)\b|\b(?:oauth|access|refresh|bearer|auth)\s+token\b.*(?:expired|revoked|invalid)|\binvalid\s+(?:oauth|access|refresh|bearer|auth)\s+token\b/i;

// Require HTTP/status context around 401 so line numbers ("index.ts:401:12") or latencies ("401 ms") never trigger auth_expired.
const AUTH_EXPIRED_RE =
  /(?:http(?:\s*\/\s*\d(?:\.\d)?)?\s+401\b|status(?:\s+code)?[\s:=]+401\b|\b401\s+(?:unauthorized|unauthenticated)\b|\b(?:unauthorized|unauthenticated|authentication[_\s-]?failed|invalid[_\s-]?grant|token[_-]expired|invalid[_-]token|not\s+logged\s+in|re-?authenticate)\b|\b(?:oauth|access|refresh|bearer|auth)\s+token\b.*(?:expired|revoked|invalid)|\binvalid\s+(?:oauth|access|refresh|bearer|auth)\s+token\b|please\s+(?:run\s+)?\/?login\b|sign\s+in\s+again)/i;

// Explicit usage/quota cap wording (excludes short-window RPM/TPM/concurrency burst limits).
const QUOTA_TEXT_RE =
  /(?:you['']ve\s+hit\s+your\s+(?:usage\s+|5-?hour\s+|weekly\s+)?limit|usage\s+limit\s+(?:exceeded|reached)|quota\s+(?:exceeded|exhausted|limit)|resource_exhausted|usageLimitExceeded|blocking_limit|5-?hour\s+limit|weekly\s+limit|plan\s+limit\s+reached|rate[_\s-]?limit.*(?:resets?\s|try\s+again\s+at\s|usage\s+limit))/i;

const BURST_OR_CAPACITY_RE =
  /\b(?:model_capacity_exhausted|no\s+capacity\s+available|concurrent\s+requests|requests\s+per[-\s]minute|tokens\s+per[-\s]minute|per-minute|\brpm\b|\btpm\b|burst\s+limit)\b|(?:requests|tokens)(?:per[a-z0-9]+)*perminute/i;

const TRANSIENT_TEXT_RE =
  /(?:http(?:\s*\/\s*\d(?:\.\d)?)?\s+(?:500|502|503|504|529)\b|status(?:\s+code)?[\s:=]+(?:500|502|503|504|529)\b|\b(?:500|502|503|504|529)\s+(?:internal|bad\s+gateway|service\s+unavailable|gateway\s+timeout|overloaded)\b|\b(?:econnreset|etimedout|econnrefused|eai_again|enotfound|epipe|socket\s+hang\s+up|fetch\s+failed|network\s+(?:error|timeout)|request\s+timed?\s*out|overloaded(?:_error)?|service\s+unavailable|bad\s+gateway|gateway\s+timeout|internal\s+server\s+error|server_error|temporarily\s+unavailable)\b)/i;

const FATAL_TEXT_RE =
  /\b(?:context[_\s-]?length[_\s-]?exceeded|prompt\s+is\s+too\s+long|maximum\s+context|invalid[_\s-]?argument|invalid[_\s-]?request|malformed\s+request|executable\s+.*not\s+found|permission\s+denied|turn\s+cancelled|400\s+bad\s+request)\b/i;

interface FlattenedAcpData {
  codes: number[];
  statuses: string[];
  texts: string[];
  retryAfterValues: Array<number | string>;
}

function flattenAcpErrorData(data: unknown, depth = 0, out?: FlattenedAcpData): FlattenedAcpData {
  const acc: FlattenedAcpData = out ?? {
    codes: [],
    statuses: [],
    texts: [],
    retryAfterValues: [],
  };
  if (depth > 10 || data === null || data === undefined) return acc;
  if (typeof data === "string") {
    if (data.trim()) acc.texts.push(data.trim());
    return acc;
  }
  if (Array.isArray(data)) {
    for (const item of data) {
      flattenAcpErrorData(item, depth + 1, acc);
    }
    return acc;
  }
  if (isRecord(data)) {
    if (typeof data["code"] === "number") acc.codes.push(data["code"]);
    if (typeof data["httpStatusCode"] === "number") acc.codes.push(data["httpStatusCode"]);
    if (typeof data["status"] === "string") acc.statuses.push(data["status"]);
    if (typeof data["reason"] === "string") acc.statuses.push(data["reason"]);
    for (const key of ["resetAt", "resetsAt", "resets_at", "retryAfter", "retry_after", "retryDelay"]) {
      const val = data[key];
      if (typeof val === "number" || typeof val === "string") {
        acc.retryAfterValues.push(val);
      }
    }
    for (const key of [
      "message",
      "details",
      "detail",
      "error",
      "cause",
      "violations",
      "quotaId",
      "quotaMetric",
      "description",
    ]) {
      if (key in data) {
        flattenAcpErrorData(data[key], depth + 1, acc);
      }
    }
  }
  return acc;
}

function parseRelativeOrAbsoluteReset(
  raw: number | string,
  now: Date,
): string | undefined {
  const nowMs = now.getTime();
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Small positive numbers (< 1e9) are relative retry-after seconds, not 1970 epoch timestamps.
    if (raw < 1e9) {
      return toIsoIfValidFuture(nowMs + Math.round(raw * 1000), nowMs);
    }
    return parseResetTimestamp(raw, now);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0 && num < 1e9) {
        return toIsoIfValidFuture(nowMs + Math.round(num * 1000), nowMs);
      }
    }
    const bareDur = parseDurationMs(trimmed, true);
    if (bareDur !== null) {
      return toIsoIfValidFuture(nowMs + bareDur, nowMs);
    }
    return parseResetTimestamp(trimmed, now);
  }
  return undefined;
}

function combineSignalText(signal: ProviderFailureSignal, extraTexts: readonly string[] = []): string {
  return [
    signal.message ?? "",
    signal.stderr ?? "",
    signal.gemini?.streamJsonError ?? "",
    ...extraTexts,
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
}

function extractCodexErrorTag(info: unknown): {
  tag: string | null;
  resetsAt?: number | string | null;
  httpStatusCode?: number;
} {
  if (typeof info === "string") {
    return { tag: info };
  }
  if (isRecord(info)) {
    const directTag =
      typeof info["type"] === "string"
        ? info["type"]
        : typeof info["code"] === "string"
          ? info["code"]
          : typeof info["kind"] === "string"
            ? info["kind"]
            : null;
    const resetsAt = readResetsAt(info);
    const httpStatusCode =
      typeof info["httpStatusCode"] === "number" ? info["httpStatusCode"] : undefined;
    if (directTag) {
      return { tag: directTag, resetsAt, httpStatusCode };
    }
    // Handle Rust serde externally-tagged enum objects (e.g. { usageLimitExceeded: {...} }, { httpConnectionFailed: { httpStatusCode: 503 } })
    const keys = Object.keys(info);
    if (keys.length === 1) {
      const variant = keys[0]!;
      const inner = info[variant];
      const innerRec = isRecord(inner) ? inner : null;
      return {
        tag: variant,
        resetsAt: readResetsAt(innerRec) ?? resetsAt,
        httpStatusCode:
          innerRec && typeof innerRec["httpStatusCode"] === "number"
            ? innerRec["httpStatusCode"]
            : httpStatusCode,
      };
    }
  }
  return { tag: null };
}

const CODEX_TRANSIENT_TAGS = new Set([
  "serverOverloaded",
  "internalServerError",
  "httpConnectionFailed",
  "streamDisconnected",
  "connectionClosed",
  "timeout",
]);

export function classifyProviderError(signal: ProviderFailureSignal): ClassifiedProviderError {
  const now = signal.now ?? new Date();
  const flattenedGemini =
    signal.provider === "gemini" && signal.gemini?.acpErrorData !== undefined
      ? flattenAcpErrorData(signal.gemini.acpErrorData)
      : null;
  const combinedRaw = combineSignalText(signal, flattenedGemini?.texts ?? []);
  const combined = normalizeQuotes(combinedRaw);
  const defaultMessage = combinedRaw || `${signal.provider} turn failed`;

  if (signal.provider === "antigravity") {
    if (isAgyVerificationRequired(combined)) {
      return {
        kind: "auth_expired",
        message: formatAgyVerificationError(combined),
        source: "agy:auth",
      };
    }
    if (isAgySignedOut(combined) || AUTH_EXPIRED_RE.test(combined)) {
      return { kind: "auth_expired", message: defaultMessage, source: "agy:auth" };
    }
    const quota = readAgyQuota(combined);
    if (quota) {
      const ms = quota.resetsInMs ?? DEFAULT_COOLDOWN_MS;
      const delay = Number.isFinite(ms) && ms <= MAX_PARSED_COOLDOWN_MS ? ms : DEFAULT_COOLDOWN_MS;
      return {
        kind: "quota_exhausted",
        resetAt: new Date(now.getTime() + delay + AGY_RESET_SLACK_MS).toISOString(),
        message: defaultMessage,
        source: "agy:quota",
      };
    }
    // A context-window limit is not an account limit.
    return { kind: "fatal_error", message: defaultMessage, source: "agy:other" };
  }

  // --- Provider-specific structured signals first ---
  if (signal.provider === "claude" && signal.claude) {
    const claude = signal.claude;

    // 1. system/api_retry carrying usage_limit (watchdog abort)
    if (claude.apiRetryUsageLimit) {
      return {
        kind: "quota_exhausted",
        message: defaultMessage,
        resetAt:
          parseResetTimestamp(claude.apiRetryUsageLimit.resetsAt, now) ??
          parseResetTimestamp(combined, now),
        source: "claude:api_retry_usage_limit",
      };
    }

    // 2. rate_limit_event with status === "rejected"
    if (claude.rateLimitInfo?.status === "rejected") {
      return {
        kind: "quota_exhausted",
        message: defaultMessage,
        resetAt:
          parseResetTimestamp(claude.rateLimitInfo.resetsAt, now) ??
          parseResetTimestamp(combined, now),
        source: "claude:rate_limit_event",
      };
    }

    // 3. assistant.error === "rate_limit": require positive quota corroboration so transient
    //    RPM/TPM burst 429s (including turns exiting before result) do not lock healthy accounts for 1h.
    if (claude.assistantError === "rate_limit") {
      const isBurst = BURST_OR_CAPACITY_RE.test(combined);
      const corroboratedQuota =
        claude.resultTerminalReason === "blocking_limit" || QUOTA_TEXT_RE.test(combined);
      if (corroboratedQuota && !isBurst) {
        return {
          kind: "quota_exhausted",
          message: defaultMessage,
          resetAt: parseResetTimestamp(combined, now),
          source: "claude:assistant_rate_limit",
        };
      }
      return {
        kind: "transient_error",
        message: defaultMessage,
        source: "claude:assistant_rate_limit_transient",
      };
    }

    if (
      claude.assistantError === "authentication_failed" ||
      claude.resultApiErrorStatus === 401
    ) {
      return {
        kind: "auth_expired",
        message: defaultMessage,
        source: "claude:auth_error",
      };
    }

    // 4. result with api_error_status === 429: corroborate with terminal_reason: "blocking_limit"
    //    or explicit quota/usage-limit text so transient RPM burst 429s are not misclassified.
    if (claude.resultApiErrorStatus === 429) {
      if (
        !BURST_OR_CAPACITY_RE.test(combined) &&
        (claude.resultTerminalReason === "blocking_limit" || QUOTA_TEXT_RE.test(combined))
      ) {
        return {
          kind: "quota_exhausted",
          message: defaultMessage,
          resetAt: parseResetTimestamp(combined, now),
          source: "claude:result_429_blocking_limit",
        };
      }
      return {
        kind: "transient_error",
        message: defaultMessage,
        source: "claude:result_429_transient",
      };
    }

    if (
      claude.resultApiErrorStatus !== undefined &&
      [500, 502, 503, 504, 529].includes(claude.resultApiErrorStatus)
    ) {
      return {
        kind: "transient_error",
        message: defaultMessage,
        source: `claude:http_${claude.resultApiErrorStatus}`,
      };
    }

    if (claude.resultApiErrorStatus === 400 && !OAUTH_EXPIRED_RE.test(combined)) {
      return {
        kind: "fatal_error",
        message: defaultMessage,
        source: "claude:http_400",
      };
    }
  }

  if (signal.provider === "codex" && signal.codex) {
    const codex = signal.codex;
    const { tag, resetsAt: infoResetsAt, httpStatusCode } = extractCodexErrorTag(
      codex.codexErrorInfo,
    );

    if (tag === "usageLimitExceeded") {
      return {
        kind: "quota_exhausted",
        message: defaultMessage,
        resetAt:
          parseResetTimestamp(codex.resetsAt, now) ??
          parseResetTimestamp(infoResetsAt, now) ??
          parseResetTimestamp(combined, now),
        source: "codex:usageLimitExceeded",
      };
    }

    if (tag === "unauthorized" || codex.rpcErrorCode === 401 || httpStatusCode === 401) {
      return {
        kind: "auth_expired",
        message: defaultMessage,
        source: "codex:unauthorized",
      };
    }

    if (
      (tag &&
        CODEX_TRANSIENT_TAGS.has(tag) &&
        (tag !== "httpConnectionFailed" ||
          httpStatusCode === undefined ||
          httpStatusCode >= 500)) ||
      (httpStatusCode !== undefined && [500, 502, 503, 504, 529].includes(httpStatusCode))
    ) {
      return {
        kind: "transient_error",
        message: defaultMessage,
        source: `codex:${tag ?? `http_${httpStatusCode}`}`,
      };
    }

    if (
      (codex.execEventType === "error" || codex.execEventType === "turn.failed") &&
      !BURST_OR_CAPACITY_RE.test(combined) &&
      QUOTA_TEXT_RE.test(combined)
    ) {
      return {
        kind: "quota_exhausted",
        message: defaultMessage,
        resetAt:
          parseResetTimestamp(codex.resetsAt, now) ?? parseResetTimestamp(combined, now),
        source: `codex:exec_${codex.execEventType}`,
      };
    }
  }

  if (signal.provider === "gemini") {
    const gemini = signal.gemini;
    const nestedCodes = flattenedGemini?.codes ?? [];
    const nestedStatuses = flattenedGemini?.statuses ?? [];

    if (
      gemini?.acpErrorCode === 401 ||
      gemini?.stderrJsonCode === 401 ||
      nestedCodes.includes(401) ||
      nestedStatuses.includes("UNAUTHENTICATED")
    ) {
      return {
        kind: "auth_expired",
        message: defaultMessage,
        source: "gemini:http_401",
      };
    }

    if (
      nestedCodes.some((c) => [500, 502, 503, 504, 529].includes(c)) ||
      nestedStatuses.includes("UNAVAILABLE") ||
      nestedStatuses.includes("INTERNAL") ||
      (gemini?.stderrJsonCode !== undefined &&
        [500, 502, 503, 504, 529].includes(gemini.stderrJsonCode))
    ) {
      return {
        kind: "transient_error",
        message: defaultMessage,
        source: "gemini:http_5xx",
      };
    }

    const isCapacityBurst =
      BURST_OR_CAPACITY_RE.test(combined) ||
      nestedStatuses.includes("MODEL_CAPACITY_EXHAUSTED");

    const acpQuota =
      gemini?.acpErrorCode === 429 ||
      nestedCodes.includes(429) ||
      nestedStatuses.includes("RESOURCE_EXHAUSTED");
    const stderrJsonQuota =
      gemini?.stderrJsonCode === 429 || gemini?.stderrJsonStatus === "RESOURCE_EXHAUSTED";
    const streamJsonQuota =
      typeof gemini?.streamJsonError === "string" &&
      /\b429\b|rate[_\s-]?limit|quota|resource_exhausted/i.test(gemini.streamJsonError);
    const exit173 = signal.exitCode === 173; // 429 % 256

    if (acpQuota || stderrJsonQuota || streamJsonQuota || exit173) {
      if (isCapacityBurst && !exit173) {
        return {
          kind: "transient_error",
          message: defaultMessage,
          source: "gemini:capacity_transient",
        };
      }
      let parsedReset: string | undefined;
      let retryAfterMs: number | undefined;
      for (const candidate of flattenedGemini?.retryAfterValues ?? []) {
        parsedReset = parseRelativeOrAbsoluteReset(candidate, now);
        if (parsedReset) {
          retryAfterMs = Date.parse(parsedReset) - now.getTime();
          break;
        }
      }
      parsedReset ??= parseResetTimestamp(combined, now);
      if (retryAfterMs === undefined && parsedReset) {
        retryAfterMs = Date.parse(parsedReset) - now.getTime();
      }

      // Strip Google's generic "(e.g. check quota)" boilerplate before checking for explicit
      // account/daily/plan quota caps so short-retry RPM bursts are not misclassified as 1h cooldowns.
      const combinedWithoutGenericBoilerplate = combined.replace(
        /\(\s*e\.g\.?\s*check\s+quota\s*\)/gi,
        "",
      );
      const hasExplicitQuotaWord =
        /\b(?:quota\s+(?:exceeded|exhausted|limit)|daily|weekly|monthly|per[-_\s]?day|plan\s+limit|usage\s+limit)\b|(?:requests|tokens)(?:per[a-z0-9]+)*perday|reset(?:s)?\s+(?:after|in|at)/i.test(
          combinedWithoutGenericBoilerplate,
        );
      const isShortRateLimitBurst =
        !exit173 &&
        !hasExplicitQuotaWord &&
        (retryAfterMs === undefined || retryAfterMs <= 60_000) &&
        (nestedStatuses.includes("RATE_LIMIT_EXCEEDED") ||
          /\brate[_\s-]?limit[_\s-]?exceeded\b/i.test(combined) ||
          (retryAfterMs !== undefined && retryAfterMs > 0 && retryAfterMs <= 60_000));
      if (isShortRateLimitBurst) {
        return {
          kind: "transient_error",
          message: defaultMessage,
          source: "gemini:short_retry_transient",
        };
      }

      return {
        kind: "quota_exhausted",
        message: defaultMessage,
        resetAt: parsedReset,
        source: acpQuota
          ? "gemini:acp_429"
          : stderrJsonQuota
            ? "gemini:stderr_json_429"
            : streamJsonQuota
              ? "gemini:stream_json_rate_limit"
              : "gemini:exit_173",
      };
    }
  }

  // --- Text-based fallback classification (all providers) ---
  // Check explicit OAuth token expiry before 400 Bad Request so RFC 6749 `400 invalid_grant` maps to auth_expired.
  if (OAUTH_EXPIRED_RE.test(combined)) {
    return {
      kind: "auth_expired",
      message: defaultMessage,
      source: `${signal.provider}:text_oauth_expired`,
    };
  }

  if (FATAL_TEXT_RE.test(combined)) {
    return {
      kind: "fatal_error",
      message: defaultMessage,
      source: `${signal.provider}:text_fatal`,
    };
  }

  if (AUTH_EXPIRED_RE.test(combined)) {
    return {
      kind: "auth_expired",
      message: defaultMessage,
      source: `${signal.provider}:text_auth_expired`,
    };
  }

  if (!BURST_OR_CAPACITY_RE.test(combined) && QUOTA_TEXT_RE.test(combined)) {
    return {
      kind: "quota_exhausted",
      message: defaultMessage,
      resetAt: parseResetTimestamp(combined, now),
      source: `${signal.provider}:text_quota_exhausted`,
    };
  }

  if (TRANSIENT_TEXT_RE.test(combined) || BURST_OR_CAPACITY_RE.test(combined)) {
    return {
      kind: "transient_error",
      message: defaultMessage,
      source: `${signal.provider}:text_transient`,
    };
  }

  return {
    kind: "fatal_error",
    message: defaultMessage,
    source: `${signal.provider}:default_fatal`,
  };
}
