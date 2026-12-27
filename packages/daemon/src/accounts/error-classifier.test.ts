import { describe, expect, it } from "vitest";
import {
  classifyProviderError,
  computeCooldownUntil,
  DEFAULT_COOLDOWN_MS,
  parseResetTimestamp,
} from "./error-classifier.js";

const NOW = new Date("2026-12-23T02:00:00.000Z");

describe("classifyProviderError", () => {
  it("recognizes Antigravity OAuth expiry and excludes context limits", () => {
    const classify = (message: string) => classifyProviderError({ provider: "antigravity", message, now: NOW });
    expect(classify("invalid_grant").kind).toBe("auth_expired");
    expect(classify("Context window token limit exceeded").kind).toBe("fatal_error");
    expect(classify("Individual quota reached. Resets in 1m2s.").resetAt)
      .toBe(new Date(NOW.getTime() + 64_000).toISOString());

    const eligibility = classify(
      "Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\nhttps://accounts.google.com/v3/signin/continue?plt=SECRET_TOKEN",
    );
    expect(eligibility.kind).toBe("auth_expired");
    expect(eligibility.message).toBe("Verify your account to continue.");
    expect(eligibility.message).not.toContain("SECRET_TOKEN");
    expect(classify("PERMISSION_DENIED (code 403): VALIDATION_REQUIRED").kind).toBe("auth_expired");
  });

  describe("Claude Code signals", () => {
    it("classifies rate_limit_event rejected with Unix epoch resetsAt as quota_exhausted", () => {
      const resetEpochSec = Math.floor(new Date("2026-12-23T05:00:00.000Z").getTime() / 1000);
      const res = classifyProviderError({
        provider: "claude",
        now: NOW,
        claude: {
          rateLimitInfo: { status: "rejected", resetsAt: resetEpochSec },
        },
      });
      expect(res.kind).toBe("quota_exhausted");
      expect(res.resetAt).toBe("2026-12-23T05:00:00.000Z");
    });

    it("classifies assistant.error === rate_limit as quota_exhausted with parsed text reset or default", () => {
      const res = classifyProviderError({
        provider: "claude",
        now: NOW,
        message: "You've hit your limit · resets 5pm (UTC)",
        claude: { assistantError: "rate_limit" },
      });
      expect(res.kind).toBe("quota_exhausted");
      expect(res.resetAt).toBe("2026-12-23T17:00:00.000Z");
    });

    it("classifies system/api_retry with usage_limit as quota_exhausted using resets_at", () => {
      const resetIso = "2026-12-23T04:30:00.000Z";
      const res = classifyProviderError({
        provider: "claude",
        now: NOW,
        claude: { apiRetryUsageLimit: { resetsAt: resetIso } },
      });
      expect(res.kind).toBe("quota_exhausted");
      expect(res.resetAt).toBe(resetIso);
    });

    it("corroborates Claude result api_error_status 429 with terminal_reason blocking_limit vs transient burst 429", () => {
      const blocking = classifyProviderError({
        provider: "claude",
        now: NOW,
        message: "Rate limit exceeded",
        claude: { resultApiErrorStatus: 429, resultTerminalReason: "blocking_limit" },
      });
      expect(blocking.kind).toBe("quota_exhausted");

      // Non-quota burst 429 without blocking_limit or usage-cap wording should be transient_error
      const burst = classifyProviderError({
        provider: "claude",
        now: NOW,
        message: "Too many concurrent requests per minute",
        claude: { resultApiErrorStatus: 429, resultTerminalReason: "api_error" },
      });
      expect(burst.kind).toBe("transient_error");
    });

    it("classifies Claude auth_expired, transient_error, and fatal_error", () => {
      expect(
        classifyProviderError({
          provider: "claude",
          now: NOW,
          claude: { assistantError: "authentication_failed" },
        }).kind,
      ).toBe("auth_expired");

      expect(
        classifyProviderError({
          provider: "claude",
          now: NOW,
          message: "HTTP 503 overloaded_error",
          claude: { resultApiErrorStatus: 529 },
        }).kind,
      ).toBe("transient_error");

      expect(
        classifyProviderError({
          provider: "claude",
          now: NOW,
          message: "Prompt is too long: 210000 tokens > 200000 maximum",
          claude: { resultApiErrorStatus: 400 },
        }).kind,
      ).toBe("fatal_error");
    });
  });

  describe("Codex signals", () => {
    it("classifies app-server usageLimitExceeded with numeric resets_at as quota_exhausted", () => {
      const resetEpochSec = Math.floor(new Date("2026-12-23T06:15:00.000Z").getTime() / 1000);
      const res = classifyProviderError({
        provider: "codex",
        now: NOW,
        codex: {
          codexErrorInfo: "usageLimitExceeded",
          resetsAt: resetEpochSec,
        },
      });
      expect(res.kind).toBe("quota_exhausted");
      expect(res.resetAt).toBe("2026-12-23T06:15:00.000Z");
    });

    it("classifies codex exec --json curly apostrophe message and parses local-tz reset timestamp", () => {
      const localNow = new Date(2026, 11, 23, 10, 0, 0, 0); // Dec 23, 2026 10:00 local
      const res = classifyProviderError({
        provider: "codex",
        now: localNow,
        message: "You’ve hit your usage limit. Upgrade to Pro or try again at 3:45 PM.",
        codex: { execEventType: "turn.failed" },
      });
      expect(res.kind).toBe("quota_exhausted");
      const expected = new Date(2026, 11, 23, 15, 45, 0, 0).toISOString();
      expect(res.resetAt).toBe(expected);
    });

    it("rolls local wall-clock time forward to next day when earlier than now", () => {
      const localNow = new Date(2026, 11, 23, 18, 0, 0, 0); // 6:00 PM local
      const res = classifyProviderError({
        provider: "codex",
        now: localNow,
        message: "You’ve hit your usage limit. Please try again at 3:45 PM.",
        codex: { execEventType: "error" },
      });
      expect(res.kind).toBe("quota_exhausted");
      const expected = new Date(2026, 11, 24, 15, 45, 0, 0).toISOString();
      expect(res.resetAt).toBe(expected);
    });

    it("classifies Codex auth_expired, transient_error, and fatal_error", () => {
      expect(
        classifyProviderError({
          provider: "codex",
          now: NOW,
          codex: { codexErrorInfo: "unauthorized" },
        }).kind,
      ).toBe("auth_expired");

      expect(
        classifyProviderError({
          provider: "codex",
          now: NOW,
          message: "fetch failed: ECONNRESET",
        }).kind,
      ).toBe("transient_error");

      expect(
        classifyProviderError({
          provider: "codex",
          now: NOW,
          message: "context_length_exceeded: maximum context length reached",
        }).kind,
      ).toBe("fatal_error");
    });
  });

  describe("Gemini CLI signals", () => {
    it("classifies ACP 429 / RESOURCE_EXHAUSTED with reset duration as quota_exhausted", () => {
      const res = classifyProviderError({
        provider: "gemini",
        now: NOW,
        message: "RESOURCE_EXHAUSTED: Quota exceeded. Your quota will reset after 1h30m.",
        gemini: { acpErrorCode: 429 },
      });
      expect(res.kind).toBe("quota_exhausted");
      expect(res.resetAt).toBe("2026-12-23T03:30:00.000Z");
    });

    it("classifies headless stream-json stdout error, json stderr 429, and POSIX exit 173 as quota_exhausted", () => {
      const streamRes = classifyProviderError({
        provider: "gemini",
        now: NOW,
        gemini: {
          streamJsonError: "Rate limit exceeded; retry after 45m",
        },
      });
      expect(streamRes.kind).toBe("quota_exhausted");
      expect(streamRes.resetAt).toBe("2026-12-23T02:45:00.000Z");

      const stderrJsonRes = classifyProviderError({
        provider: "gemini",
        now: NOW,
        gemini: { stderrJsonCode: 429 },
      });
      expect(stderrJsonRes.kind).toBe("quota_exhausted");
      expect(stderrJsonRes.resetAt).toBeUndefined();

      const exit173Res = classifyProviderError({
        provider: "gemini",
        now: NOW,
        exitCode: 173,
        stderr: "Quota exhausted",
      });
      expect(exit173Res.kind).toBe("quota_exhausted");
    });

    it("classifies Gemini auth_expired, transient_error, and fatal_error", () => {
      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "UNAUTHENTICATED: invalid_grant token has been expired or revoked",
        }).kind,
      ).toBe("auth_expired");

      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "503 Service Unavailable",
        }).kind,
      ).toBe("transient_error");

      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "INVALID_ARGUMENT: malformed request schema",
        }).kind,
      ).toBe("fatal_error");
    });
  });

  describe("computeCooldownUntil and parseResetTimestamp", () => {
    it("uses parsed future reset timestamp and falls back to 1 hour when missing or in the past", () => {
      const nowMs = NOW.getTime();
      expect(computeCooldownUntil("2026-12-23T04:00:00.000Z", nowMs)).toBe(
        "2026-12-23T04:00:00.000Z",
      );
      expect(computeCooldownUntil(undefined, nowMs)).toBe(
        new Date(nowMs + DEFAULT_COOLDOWN_MS).toISOString(),
      );
      // Past reset time falls back to fixed 1-hour cooldown to avoid immediate re-selection loops
      expect(computeCooldownUntil("2026-12-23T01:59:00.000Z", nowMs)).toBe(
        new Date(nowMs + DEFAULT_COOLDOWN_MS).toISOString(),
      );
      expect(parseResetTimestamp("invalid-date", NOW)).toBeUndefined();
    });

    it("anchors non-UTC IANA timezone wall-clock resets to target timezone calendar date and accepts bare time values", () => {
      // 2026-12-22T18:18:00Z is 2026-12-23 05:18 AEDT (+11:00) in Australia/Melbourne.
      // "resets 7am (Australia/Melbourne)" must resolve to 2026-12-23 07:00 AEDT = 2026-12-22T20:00:00.000Z!
      const utcNow = new Date("2026-12-22T18:18:00.000Z");
      expect(
        parseResetTimestamp(
          "You've hit your 5-hour limit · resets 7am (Australia/Melbourne)",
          utcNow,
        ),
      ).toBe("2026-12-22T20:00:00.000Z");

      // Bare time string in structured resetsAt field (no "resets" prefix)
      expect(parseResetTimestamp("7am (Australia/Melbourne)", utcNow)).toBe(
        "2026-12-22T20:00:00.000Z",
      );
    });

    it("avoids misparsing bare dates as hours, handles bare UTC suffix, compound 'and' durations, and rejects bare 401 in stack traces", () => {
      // M-22: "Dec 24, 2026" without a time must NOT parse "20" as 20:00
      expect(parseResetTimestamp("Quota reset scheduled on Dec 24, 2026", NOW)).toBeUndefined();
      // M-22: bare UTC suffix without parentheses
      expect(parseResetTimestamp("resets 5:00 PM UTC", NOW)).toBe("2026-12-23T17:00:00.000Z");
      // M-22: compound duration with "and"
      expect(parseResetTimestamp("try again in 2 hours and 30 minutes", NOW)).toBe(
        "2026-12-23T04:30:00.000Z",
      );

      // M-14: bare 401 in stack trace / latency must NOT classify as auth_expired
      expect(
        classifyProviderError({
          provider: "claude",
          now: NOW,
          message: "Error at index.ts:401:12 after 401 ms",
        }).kind,
      ).toBe("fatal_error");

      // M-01: transient Claude RPM burst with assistantError="rate_limit" must NOT trigger 1h quota_exhausted
      expect(
        classifyProviderError({
          provider: "claude",
          now: NOW,
          message: "Too many concurrent requests per minute, retry after 5s",
          claude: { assistantError: "rate_limit", resultApiErrorStatus: 429 },
        }).kind,
      ).toBe("transient_error");

      // M-12: Gemini ACP -32603 wrapping nested RESOURCE_EXHAUSTED in error.data + relative retryAfter seconds
      const gemNested = classifyProviderError({
        provider: "gemini",
        now: NOW,
        message: "Internal error",
        gemini: {
          acpErrorCode: -32603,
          acpErrorData: {
            error: { code: 429, status: "RESOURCE_EXHAUSTED", retryAfter: 900 },
          },
        },
      });
      expect(gemNested.kind).toBe("quota_exhausted");
      expect(gemNested.resetAt).toBe("2026-12-23T02:15:00.000Z");

      // M-12: Gemini MODEL_CAPACITY_EXHAUSTED is transient, not 1h quota lockout
      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "MODEL_CAPACITY_EXHAUSTED: No capacity available right now",
          gemini: { acpErrorCode: 429 },
        }).kind,
      ).toBe("transient_error");

      // M-21: Codex structured transient codexErrorInfo variants classify as transient_error
      expect(
        classifyProviderError({
          provider: "codex",
          now: NOW,
          message: "Backend overloaded",
          codex: { codexErrorInfo: "serverOverloaded" },
        }).kind,
      ).toBe("transient_error");
      expect(
        classifyProviderError({
          provider: "codex",
          now: NOW,
          message: "Upstream error",
          codex: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } },
        }).kind,
      ).toBe("transient_error");
    });

    it("covers Pass 2 edge cases: uncorroborated Claude rate_limit, OAuth 400 invalid_grant, Gemini fractional/short/5xx, 500ms, Z suffix, Codex 4xx", () => {
      // P2-M08: assistantError="rate_limit" WITHOUT resultApiErrorStatus or quota corroboration is transient
      expect(
        classifyProviderError({
          provider: "claude",
          now: NOW,
          message: "Request exceeded per-minute rate limit, please slow down",
          claude: { assistantError: "rate_limit" },
        }).kind,
      ).toBe("transient_error");

      // P2-M11: RFC 6749 OAuth 400 Bad Request: invalid_grant must be auth_expired (not fatal_error)
      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "400 Bad Request: invalid_grant (Token has been expired or revoked)",
        }).kind,
      ).toBe("auth_expired");

      // P2-M11: Gemini fractional retryDelay & short-retry 429 RATE_LIMIT_EXCEEDED -> transient_error
      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "Rate limit exceeded",
          gemini: {
            acpErrorCode: -32603,
            acpErrorData: {
              error: {
                code: 429,
                status: "RESOURCE_EXHAUSTED",
                details: [{ reason: "RATE_LIMIT_EXCEEDED", retryDelay: "42.5s" }],
              },
            },
          },
        }).kind,
      ).toBe("transient_error");

      // P2-M11: Gemini nested 503 UNAVAILABLE in acpErrorData -> transient_error
      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "Internal error",
          gemini: {
            acpErrorCode: -32603,
            acpErrorData: {
              error: { code: 503, status: "UNAVAILABLE", message: "Backend unavailable" },
            },
          },
        }).kind,
      ).toBe("transient_error");

      // P2-M17: "500ms" must NOT parse as 500 minutes; bare "Z" suffix parses as UTC
      expect(parseResetTimestamp("retry after 500ms", NOW)).toBeUndefined();
      expect(parseResetTimestamp("resets 5:00 PM Z", NOW)).toBe("2026-12-23T17:00:00.000Z");

      // P2-M19: Codex httpConnectionFailed with 400 is fatal_error; bare "500" count is fatal_error
      expect(
        classifyProviderError({
          provider: "codex",
          now: NOW,
          message: "Bad request payload",
          codex: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } } },
        }).kind,
      ).toBe("fatal_error");
      expect(
        classifyProviderError({
          provider: "claude",
          now: NOW,
          message: "Processed 500 items before schema mismatch",
        }).kind,
      ).toBe("fatal_error");
    });

    it("labelled example set: Gemini 429 boilerplate/RPM vs real quota and OAuth vs non-auth 400 parse errors", () => {
      // P3-M06: Google API RPM burst with boilerplate "(e.g. check quota)" + GenerateRequestsPerMinute + retryDelay 15s -> transient_error
      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "Resource has been exhausted (e.g. check quota).",
          gemini: {
            acpErrorCode: -32603,
            acpErrorData: [
              { details: "Request failed with status 429" },
              {
                code: 429,
                status: "RESOURCE_EXHAUSTED",
                details: [
                  {
                    violations: [
                      {
                        quotaId: "GenerateRequestsPerMinutePerProjectPerModel",
                        quotaMetric: "generativelanguage.googleapis.com/generate_content_requests",
                      },
                    ],
                  },
                  { retryDelay: "15s" },
                ],
              },
            ],
          },
        }).kind,
      ).toBe("transient_error");

      // P3-M06: Genuine daily quota exhaustion (PerDay + reset after 3h) -> quota_exhausted
      const dailyQuota = classifyProviderError({
        provider: "gemini",
        now: NOW,
        message: "Resource has been exhausted (e.g. check quota). reset after 3h",
        gemini: {
          acpErrorCode: 429,
          acpErrorData: {
            details: [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProject" }] }],
          },
        },
      });
      expect(dailyQuota.kind).toBe("quota_exhausted");
      expect(dailyQuota.resetAt).toBe("2026-12-23T05:00:00.000Z");

      // P3-M07: Non-auth "invalid token" parse/validation errors must stay fatal_error (NOT reauth_required)
      expect(
        classifyProviderError({
          provider: "claude",
          now: NOW,
          message: "400 Bad Request: invalid token count exceeds maximum",
        }).kind,
      ).toBe("fatal_error");
      expect(
        classifyProviderError({
          provider: "codex",
          now: NOW,
          message: "SyntaxError: Invalid token '<' in JSON at position 0",
        }).kind,
      ).toBe("fatal_error");

      // P3-M07 + P3-M13: Auth-qualified invalid token & Claude 400 invalid_grant must classify as auth_expired
      expect(
        classifyProviderError({
          provider: "claude",
          now: NOW,
          message: "400 Bad Request: invalid_grant",
          claude: { resultApiErrorStatus: 400 },
        }).kind,
      ).toBe("auth_expired");
      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "400 Bad Request: invalid access token",
        }).kind,
      ).toBe("auth_expired");

      // P4-M01: Deeply nested [acpErrorData, stderrJson.rawError] with TPM CamelCase quotaId (depth 6+)
      // and NO retryDelay must still classify as transient_error (not 1h quota lockout).
      expect(
        classifyProviderError({
          provider: "gemini",
          now: NOW,
          message: "Resource has been exhausted (e.g. check quota).",
          gemini: {
            acpErrorCode: -32603,
            acpErrorData: [
              { details: "Request failed with status 429" },
              {
                error: {
                  code: 429,
                  status: "RESOURCE_EXHAUSTED",
                  details: [
                    {
                      violations: [
                        {
                          quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier",
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        }).kind,
      ).toBe("transient_error");

      // P4-M01: Deeply nested CamelCase PerDay quotaId with short retryDelay: "20s" and boilerplate
      // "(e.g. check quota)" must classify as quota_exhausted (not transient_error).
      const nestedDaily = classifyProviderError({
        provider: "gemini",
        now: NOW,
        message: "Resource has been exhausted (e.g. check quota).",
        gemini: {
          acpErrorCode: -32603,
          acpErrorData: [
            { details: "Request failed with status 429" },
            {
              error: {
                code: 429,
                status: "RESOURCE_EXHAUSTED",
                details: [
                  {
                    violations: [
                      {
                        quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
                      },
                    ],
                  },
                  { retryDelay: "20s" },
                ],
              },
            },
          ],
        },
      });
      expect(nestedDaily.kind).toBe("quota_exhausted");
      expect(nestedDaily.resetAt).toBe("2026-12-23T02:00:20.000Z");
    });
  });
});
