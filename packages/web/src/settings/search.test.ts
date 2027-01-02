import { describe, expect, it } from "vitest";
import { SETTINGS_CATALOG, SETTINGS_SECTIONS } from "./catalog";
import { buildSettingsSearchItems, searchSettings, forPhone } from "./search";

describe("settings search engine", () => {
  const items = buildSettingsSearchItems();

  it("indexes all five required domains with unique control targets", () => {
    const sectionIds = SETTINGS_SECTIONS.map((s) => s.id);
    expect(sectionIds).toEqual([
      "sidebar",
      "messages",
      "shortcuts",
      "providers",
      "profiles",
      "tools",
      "safety",
      "plugins",
      "daemon",
      "notifications",
      "remote",
      "import",
    ]);

    const controlIds = items
      .map((item) => item.controlId)
      .filter((id): id is string => id !== null);
    expect(new Set(controlIds).size).toBe(controlIds.length);
    expect(SETTINGS_CATALOG.length).toBeGreaterThanOrEqual(16);
  });

  it("finds the shared message controls by behavior and send key", () => {
    for (const query of ["steer", "queue", "send enter"]) {
      expect(searchSettings(items, query)[0]?.controlId).toBe("ctrl-messages");
    }
  });

  it("opens the Antigravity account tab from settings search", () => {
    expect(searchSettings(items, "agy accounts")[0]?.controlId).toBe("ctrl-providers-tab-antigravity");
  });

  it("finds settings by multi-token queries in any word order", () => {
    const forward = searchSettings(items, "daemon port");
    const reversed = searchSettings(items, "port daemon");
    expect(forward[0]?.controlId).toBe("ctrl-daemon-port");
    expect(reversed[0]?.controlId).toBe("ctrl-daemon-port");
  });

  it("ranks visible label matches ahead of hidden keyword matches", () => {
    const relay = searchSettings(items, "relay");
    expect(relay[0]?.controlId).toBe("ctrl-remote-relay");

    const compact = searchSettings(items, "compact");
    expect(compact[0]?.controlId).toBe("ctrl-sidebar-compact");
  });

  it("matches controls via hidden option and synonym keywords without scattered false positives", () => {
    const qrHits = searchSettings(items, "x25519");
    expect(qrHits.map((i) => i.controlId)).toContain("ctrl-remote-qr");

    const promptHits = searchSettings(items, "appendSystemPrompt");
    expect(promptHits.map((i) => i.controlId)).toContain("ctrl-tools-prompt");
    expect(promptHits.map((i) => i.controlId)).toContain("ctrl-profiles-prompt");

    // Scattered letters in hidden keywords should NOT match (contiguous only on hidden)
    expect(searchSettings(items, "x59")).toEqual([]);
  });

  it("finds the agent tools switch and its page", () => {
    expect(searchSettings(items, "agent tools")[0]?.section).toBe("tools");
    expect(searchSettings(items, "agent tools").map((i) => i.controlId)).toContain(
      "ctrl-tools-agent",
    );
    expect(searchSettings(items, "mcp").map((i) => i.controlId)).toContain("ctrl-tools-agent");
  });

  it("finds the notification switches and the test button", () => {
    expect(searchSettings(items, "notifications")[0]?.section).toBe("notifications");
    expect(searchSettings(items, "notify_user").map((i) => i.controlId)).toContain(
      "ctrl-notifications-agent",
    );
    expect(searchSettings(items, "permission").map((i) => i.controlId)).toContain(
      "ctrl-notifications-permission",
    );
    expect(searchSettings(items, "test notification")[0]?.controlId).toBe(
      "ctrl-notifications-test",
    );
  });

  it("includes section page entries and returns empty array for blank query", () => {
    expect(searchSettings(items, "   ")).toEqual([]);
    const daemonPages = searchSettings(items, "daemon config");
    expect(daemonPages.some((i) => i.controlId === null && i.section === "daemon")).toBe(true);
  });

  it("finds the notification sound switch", () => {
    for (const query of ["notification sound", "sound", "beep"]) {
      expect(searchSettings(items, query)[0]).toMatchObject({
        section: "notifications",
        controlId: "notification-sound",
      });
    }
  });

  it("indexes Providers & Accounts controls including priority, auto-fallback, wait-resume, and vendor tabs", () => {
    const fallbackHits = searchSettings(items, "auto-fallback");
    expect(fallbackHits[0]?.controlId).toBe("ctrl-providers-auto-fallback");

    const waitHits = searchSettings(items, "wait-resume");
    expect(waitHits[0]?.controlId).toBe("ctrl-providers-wait-resume");

    const priorityHits = searchSettings(items, "account priority");
    expect(priorityHits.map((i) => i.controlId)).toContain("ctrl-providers-account-priority");

    const codexHits = searchSettings(items, "codex accounts");
    expect(codexHits[0]).toMatchObject({
      controlId: "ctrl-providers-tab-codex",
      providerId: "codex",
    });

    const gptHits = searchSettings(items, "gpt");
    expect(gptHits.some((i) => i.providerId === "codex")).toBe(true);
  });

  it("finds the Antigravity provider controls", () => {
    const targets = searchSettings(items, "antigravity").map((item) => item.controlId);
    expect(targets).toEqual(
      expect.arrayContaining([
        "ctrl-provider-antigravity-enabled",
        "ctrl-provider-antigravity-command",
        "ctrl-provider-antigravity-env",
      ]),
    );
  });

  it("supports extensible catalog entries (for #12 multi-account integration)", () => {
    const extended = buildSettingsSearchItems([
      {
        id: "providers.accounts.fallback",
        section: "providers",
        title: "Auto-fallback on quota limit",
        description: "Automatically switch to next priority account when rate limited.",
        controlId: "ctrl-providers-auto-fallback",
        keywords: ["quota", "priority", "account", "failover"],
      },
    ]);
    const hits = searchSettings(extended, "quota fallback");
    expect(hits[0]?.controlId).toBe("ctrl-providers-auto-fallback");
  });

  it("talks about the phone on a phone, on the notifications page only", () => {
    const items = buildSettingsSearchItems();
    const onPhone = items.map((item) => forPhone(item.section, item));
    expect(searchSettings(onPhone, "notifications on this phone")[0]?.controlId).toBe(
      "ctrl-notifications-all",
    );
    const words = (list: typeof items, section: string) =>
      list.filter((item) => item.section === section).map((i) => `${i.title} ${i.description}`);
    expect(words(onPhone, "notifications").join()).not.toContain("Mac");
    expect(words(onPhone, "remote")).toEqual(words(items, "remote"));
  });

  it("finds the CLI session import section and control by import and provider keywords", () => {
    for (const query of ["import", "import cli", "cli sessions"]) {
      const hits = searchSettings(items, query);
      expect(hits[0]?.section).toBe("import");
      expect(hits.map((i) => i.controlId)).toContain("ctrl-import-cli-sessions");
    }
  });
});
