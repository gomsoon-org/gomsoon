// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  PLUGIN_SANDBOX_CHANNEL,
  createSessionToken,
  parseGuestMessage,
} from "./sandbox-protocol.js";
import { SANDBOX_CSP, buildSandboxSrcDoc, escapeInlineScript } from "./sandbox-doc.js";
import { DARK_THEME_TOKENS, LIGHT_THEME_TOKENS, readHostTheme, subscribeHostTheme } from "./theme.js";

describe("sandbox protocol allowlist", () => {
  const token = "tok-abc-123";

  it("accepts valid allowlisted guest messages", () => {
    expect(parseGuestMessage({ channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:boot" }, token)).toEqual({
      channel: PLUGIN_SANDBOX_CHANNEL,
      token,
      type: "guest:boot",
    });

    expect(
      parseGuestMessage(
        {
          channel: PLUGIN_SANDBOX_CHANNEL,
          token,
          type: "guest:rpc-request",
          callId: "c1",
          name: "issues",
          input: { open: true },
        },
        token,
      ),
    ).toEqual({
      channel: PLUGIN_SANDBOX_CHANNEL,
      token,
      type: "guest:rpc-request",
      callId: "c1",
      name: "issues",
      input: { open: true },
    });

    expect(
      parseGuestMessage(
        {
          channel: PLUGIN_SANDBOX_CHANNEL,
          token,
          type: "guest:action",
          action: "openUrl",
          url: "https://gomsoon.com/docs",
        },
        token,
      ),
    ).toEqual({
      channel: PLUGIN_SANDBOX_CHANNEL,
      token,
      type: "guest:action",
      action: "openUrl",
      url: "https://gomsoon.com/docs",
    });

    expect(
      parseGuestMessage(
        { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:resize", height: 240 },
        token,
      ),
    ).toEqual({
      channel: PLUGIN_SANDBOX_CHANNEL,
      token,
      type: "guest:resize",
      height: 240,
    });
  });

  it("rejects spoofed tokens, wrong channels, unknown types, and disallowed actions", () => {
    expect(parseGuestMessage({ channel: PLUGIN_SANDBOX_CHANNEL, token: "wrong", type: "guest:boot" }, token)).toBeNull();
    expect(parseGuestMessage({ channel: "other", token, type: "guest:boot" }, token)).toBeNull();
    expect(parseGuestMessage({ channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:eval" }, token)).toBeNull();
    expect(
      parseGuestMessage(
        { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:action", action: "openUrl", url: "javascript:alert(1)" },
        token,
      ),
    ).toBeNull();
    expect(
      parseGuestMessage(
        { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:action", action: "openUrl", url: "file:///etc/passwd" },
        token,
      ),
    ).toBeNull();
    expect(
      parseGuestMessage(
        { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:action", action: "readHostDom" },
        token,
      ),
    ).toBeNull();
    expect(
      parseGuestMessage(
        { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:resize", height: Number.NaN },
        token,
      ),
    ).toBeNull();
    expect(
      parseGuestMessage(
        { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:resize", height: -10 },
        token,
      ),
    ).toBeNull();
    expect(
      parseGuestMessage(
        { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:rpc-request", callId: "", name: "issues" },
        token,
      ),
    ).toBeNull();
  });

  it("generates unique session tokens", () => {
    const a = createSessionToken();
    const b = createSessionToken();
    expect(a.length).toBeGreaterThanOrEqual(16);
    expect(a).not.toBe(b);
  });
});

describe("sandbox srcDoc builder", () => {
  it("escapes closing script tags so inline scripts cannot break out", () => {
    const escaped = escapeInlineScript('const s = "</script><script>alert(1)</script>";');
    expect(escaped.toLowerCase()).not.toContain("</script");
  });

  it("embeds strict CSP and initial theme tokens for light and dark modes", () => {
    const doc = buildSandboxSrcDoc({
      token: "tok-1",
      guestScript: 'console.log("</script>");',
      guestStyles: ".pl-card { padding: 8px; }",
      theme: { scheme: "light", narrow: false, tokens: LIGHT_THEME_TOKENS },
    });
    expect(doc).toContain(SANDBOX_CSP);
    expect(doc).toContain('data-theme="light"');
    expect(doc).toContain("color-scheme: light");
    expect(doc).toContain(`--gm-canvas: ${LIGHT_THEME_TOKENS["--gm-canvas"]}`);
    expect(doc.toLowerCase().match(/<\/script>/g)?.length).toBe(1);
  });
});

describe("host theme synchronization", () => {
  it("reads dark and light theme schemes and notifies subscribers on change", async () => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.style.removeProperty("--gm-canvas");
    expect(readHostTheme(document).scheme).toBe("dark");
    expect(readHostTheme(document).tokens["--gm-canvas"]).toBe(DARK_THEME_TOKENS["--gm-canvas"]);

    const updates: string[] = [];
    const stop = subscribeHostTheme((next) => updates.push(next.scheme), window);
    try {
      document.documentElement.setAttribute("data-theme", "light");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(readHostTheme(document).scheme).toBe("light");
      expect(updates).toContain("light");
    } finally {
      stop();
      document.documentElement.removeAttribute("data-theme");
    }
  });
});
