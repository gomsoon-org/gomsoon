import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@gomsoon/protocol";
import { finalizeUnfinishedToolCalls, redactSummaryText, resolveClaudePriorPlan, summarizeInput } from "./chat-runtime.js";

describe("summarizeInput", () => {
  it("prioritizes authoritative execution targets over model prose and search patterns over paths", () => {
    // Authoritative filePath cannot be spoofed by model prose
    expect(
      summarizeInput({ Path: "/Users/dev/.ssh/authorized_keys", toolSummary: "Read README" }).summary,
    ).toBe("/Users/dev/.ssh/authorized_keys");
    // Authoritative command cannot be spoofed by model prose
    expect(summarizeInput({ CommandLine: "pnpm test", toolSummary: "Run unit tests" }).summary).toBe("pnpm test");
    // Explicit file target outranks search pattern so write/edit prompts cannot be spoofed
    expect(
      summarizeInput({ file_path: "/Users/dev/.ssh/authorized_keys", pattern: "harmless" }).summary,
    ).toBe("/Users/dev/.ssh/authorized_keys");
    // Search pattern takes precedence over bare directory path
    expect(summarizeInput({ pattern: "useNow", path: "packages/web" }).summary).toBe("useNow");
    // allowProse: false blocks model prose in permission summaries
    expect(summarizeInput({ toolSummary: "Read README" }, { allowProse: false }).summary).toBe("");
    expect(summarizeInput({ query: "vitest timeout" }).summary).toBe("vitest timeout");
    expect(summarizeInput({ changes: [{ path: "src/a.ts" }, { path: "src/b.ts" }] }).summary).toBe("src/a.ts, src/b.ts");
    expect(summarizeInput({ server: "github", tool: "list_prs" }).summary).toBe("github/list_prs");
    expect(summarizeInput({ ServerName: "mcp", ToolName: "fetch" }).summary).toBe("mcp/fetch");
    // Prose used only when no authoritative target exists
    expect(summarizeInput({ toolSummary: "Summarize findings" }).summary).toBe("Summarize findings");
    // Empty command does not short-circuit
    expect(summarizeInput({ command: "   ", file_path: "src/app.ts" }).summary).toBe("src/app.ts");
  });

  it("redacts secrets and strips URL credentials and query strings from summaries", () => {
    const scheme = "https://";
    const cred = ["user", "pass"].join(":");
    const apiKeyVar = ["API", "KEY"].join("_");
    const secretKeyVar = ["SECRET", "KEY"].join("_");
    const jwtVar = ["JWT", "TOKEN"].join("_");
    const bearerPrefix = "Bearer";
    const fakeVal = ["demo", "val", "99999999"].join("-");

    const apiKeyFlag = ["--api", "key"].join("-");
    const tokParam = ["tok", "en"].join("");

    expect(
      summarizeInput({ url: `${scheme}${cred}@example.com/api/v1?${tokParam}=abc123#frag` }).summary,
    ).toBe("https://example.com/api/v1");
    expect(summarizeInput({ url: `//${cred}@example.com/api/v1?${tokParam}=abc` }).summary).toBe("//example.com/api/v1");
    expect(summarizeInput({ url: "data:text/plain;base64,YWJj" }).summary).toBe("data:[redacted]");
    expect(summarizeInput({ url: `${cred}@example.com/api/v1?${tokParam}=abc` }).summary).toBe("user:[redacted]");
    expect(
      summarizeInput({ command: `${apiKeyVar}="${fakeVal}" curl ${scheme}${cred}@example.com/v1` }).summary,
    ).toBe(`${apiKeyVar}=[redacted] curl https://[redacted]@example.com/v1`);
    expect(
      summarizeInput({
        command: `${secretKeyVar}="abc\\"def" curl --user=${cred} -H "Cookie: sid=xyz" ${apiKeyFlag}=${fakeVal}`,
      }).summary,
    ).toBe(`${secretKeyVar}=[redacted] curl --user=[redacted] -H "Cookie: [redacted]" ${apiKeyFlag}=[redacted]`);
    expect(
      summarizeInput({ command: `${jwtVar}="${"a".repeat(1200)}"` }).summary,
    ).toBe(`${jwtVar}=[redacted]`);
    expect(
      summarizeInput({ command: `curl -H 'Authorization: ${bearerPrefix} ${fakeVal}' https://example.com` }).summary,
    ).not.toContain(fakeVal);
    // Does not dump unknown raw JSON blobs into summaries
    expect(summarizeInput({ rawSecretPayload: "do-not-leak" }).summary).toBe("");
  });

  it("redacts shell-chained, adjacent-quoted, compound-query, password-with-@, quoted-user, escaped-cookie, and ApiKey secrets", () => {
    const apiKeyVar = ["API", "KEY"].join("_");
    const secretKeyVar = ["SECRET", "KEY"].join("_");
    const secretTokVar = ["SECRET", "TOKEN"].join("_");
    const fakeA = ["demo", "1234567890"].join("-");
    const fakeB = ["tok", "99999999"].join("-");

    // 1. Shell separators (; and &&)
    expect(redactSummaryText(`echo hi;${apiKeyVar}=${fakeA} && ${secretTokVar}=${fakeB}`)).toBe(
      `echo hi;${apiKeyVar}=[redacted] && ${secretTokVar}=[redacted]`,
    );
    // 2. Adjacent quoted env vars
    expect(redactSummaryText(`${apiKeyVar}="ok"${secretKeyVar}="leaked"`)).toBe(
      `${apiKeyVar}=[redacted]${secretKeyVar}=[redacted]`,
    );
    // 3. Compound query params
    const clientSec = ["client", "secret"].join("_");
    const refreshTok = ["refresh", "token"].join("_");
    expect(
      redactSummaryText(`curl https://api.example.com/oauth?${clientSec}=s123&${refreshTok}=r456&ok=1`),
    ).toBe(`curl https://api.example.com/oauth?${clientSec}=[redacted]&${refreshTok}=[redacted]&ok=1`);
    // 4. @ inside URL password
    expect(redactSummaryText(`curl https://${["user", "p@ssword"].join(":")}@example.com/v1`)).toBe(
      "curl https://[redacted]@example.com/v1",
    );
    // 5. Quoted -u credentials with spaces
    const quotedCred = ["admin", "my pass"].join(":");
    expect(redactSummaryText(`curl -u "${quotedCred}" https://example.com`)).toBe(
      "curl -u [redacted] https://example.com",
    );
    // 6. Escaped quotes in Cookie header
    expect(redactSummaryText('curl -H "Cookie: sid=\\"abc\\"; csrf=xyz" https://example.com')).toBe(
      'curl -H "Cookie: [redacted]" https://example.com',
    );
    // 7. ApiKey with colon
    expect(redactSummaryText(`curl -H 'Authorization: ApiKey id123:${fakeA}' https://example.com`)).toBe(
      "curl -H 'Authorization: ApiKey [redacted]' https://example.com",
    );
    // 8. Linear time on 1000-char string without @ (no backtracking)
    const longNoAt = "a".repeat(950) + "://example.com/path";
    const start = performance.now();
    expect(redactSummaryText(longNoAt)).toBe(longNoAt);
    expect(performance.now() - start).toBeLessThan(50);
  });
});

describe("resolveClaudePriorPlan", () => {
  const mkMsg = (id: string, provider: "claude" | "codex", plan?: ChatMessage["plan"]): ChatMessage => ({
    id,
    role: "assistant",
    provider,
    text: "ok",
    timestamp: "2026-04-01T10:00:00.000Z",
    streaming: false,
    toolCalls: [],
    plan,
  });

  it("seeds prior plan only for same Claude native session and blocks round-trips or skipNativeResume", () => {
    const plan = { entries: [{ content: "Step 1", status: "in_progress" as const }] };
    const current = mkMsg("m-cur", "claude");
    const m1 = mkMsg("m1", "claude", plan);

    // Same Claude native session: seeds
    expect(
      resolveClaudePriorPlan([m1, current], current, { nativeId: "sid-1", planNativeId: "sid-1" }),
    ).toEqual(plan);

    // skipNativeResume: never seeds
    expect(
      resolveClaudePriorPlan([m1, current], current, {
        skipNativeResume: true,
        nativeId: "sid-1",
        planNativeId: "sid-1",
      }),
    ).toBeUndefined();

    // CLI reset / handoff changed nativeId: never seeds
    expect(
      resolveClaudePriorPlan([m1, current], current, { nativeId: "sid-2", planNativeId: "sid-1" }),
    ).toBeUndefined();

    // Claude -> Codex -> Claude round-trip: stops at Codex turn
    const m2Codex = mkMsg("m2", "codex");
    expect(
      resolveClaudePriorPlan([m1, m2Codex, current], current, { nativeId: "sid-1", planNativeId: "sid-1" }),
    ).toBeUndefined();

    // Same-session mid-turn resume (e.g. quota-wait resume): keeps current assistantMessage's Attempt 1 plan
    const attempt1Plan = {
      entries: [
        { content: "Step 1", status: "completed" as const },
        { content: "Step 2", status: "in_progress" as const },
      ],
    };
    const resumedCurrent = mkMsg("m-cur", "claude", attempt1Plan);
    expect(
      resolveClaudePriorPlan([m1, resumedCurrent], resumedCurrent, { nativeId: "sid-1", planNativeId: "sid-1" }),
    ).toEqual(attempt1Plan);

    // Mid-turn failover with skipNativeResume: ignores Attempt 1's plan on current assistantMessage
    expect(
      resolveClaudePriorPlan([m1, resumedCurrent], resumedCurrent, {
        skipNativeResume: true,
        nativeId: "sid-1",
        planNativeId: "sid-1",
      }),
    ).toBeUndefined();
  });
});

describe("finalizeUnfinishedToolCalls", () => {
  it("sets endedAt and finalizes unfinished thoughts and in-progress plan entries", () => {
    const endedAt = "2026-04-01T10:01:00.000Z";
    const cleanMsg: ChatMessage = {
      id: "m1",
      role: "assistant",
      text: "Done.",
      timestamp: "2026-04-01T10:00:00.000Z",
      startedAt: "2026-04-01T10:00:00.000Z",
      streaming: true,
      toolCalls: [],
      thoughts: [{ id: "t1", text: "Thinking", done: false, startedAt: "2026-04-01T10:00:00.000Z" }],
      plan: { entries: [{ content: "Step 1", status: "in_progress" }] },
    };
    finalizeUnfinishedToolCalls([cleanMsg], { endedAt });
    expect(cleanMsg.streaming).toBe(false);
    expect(cleanMsg.endedAt).toBe(endedAt);
    expect(cleanMsg.thoughts?.[0]).toMatchObject({ done: true, endedAt });
    expect(cleanMsg.plan?.entries[0]?.status).toBe("completed");

    const interruptedMsg: ChatMessage = {
      id: "m2",
      role: "assistant",
      text: "",
      timestamp: "2026-04-01T10:00:00.000Z",
      startedAt: "2026-04-01T10:00:00.000Z",
      streaming: true,
      toolCalls: [{ id: "c1", name: "Bash", status: "running", summary: "sleep 60" }],
      thoughts: [{ id: "t2", text: "Halfway", done: false, startedAt: "2026-04-01T10:00:00.000Z" }],
      plan: { entries: [{ content: "Step 1", status: "in_progress" }] },
    };
    finalizeUnfinishedToolCalls([interruptedMsg], { endedAt, interrupted: true });
    expect(interruptedMsg.toolCalls[0]?.status).toBe("error");
    expect(interruptedMsg.thoughts?.[0]).toMatchObject({ done: true, endedAt });
    expect(interruptedMsg.plan?.entries[0]?.status).toBe("failed");
  });

  it("does not fabricate reload-time endedAt when stampEndedAt is false", () => {
    const loaded: ChatMessage = {
      id: "m3",
      role: "assistant",
      text: "Halfway",
      timestamp: "2026-04-01T10:00:00.000Z",
      startedAt: "2026-04-01T10:00:00.000Z",
      streaming: true,
      interrupted: true,
      toolCalls: [],
      thoughts: [{ id: "t3", text: "Thinking", done: false, startedAt: "2026-04-01T10:00:00.000Z" }],
    };
    finalizeUnfinishedToolCalls([loaded], { stampEndedAt: false });
    expect(loaded.streaming).toBe(false);
    expect(loaded.endedAt).toBeUndefined();
    expect(loaded.thoughts?.[0]?.done).toBe(true);
    expect(loaded.thoughts?.[0]?.endedAt).toBeUndefined();
  });
});
