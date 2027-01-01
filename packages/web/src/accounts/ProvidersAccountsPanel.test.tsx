import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AccountOnboardingSession, AccountsState, UsageAccount } from "@gomsoon/protocol";
import { createEmptyAccountsState } from "./accounts-state";
import { ProvidersAccountsPanel } from "./ProvidersAccountsPanel";

const NOW = Date.parse("2026-12-23T10:00:00.000Z");

function buildSampleState(): AccountsState {
  const base = createEmptyAccountsState();
  return {
    ...base,
    version: 3,
    providers: {
      ...base.providers,
      claude: {
        provider: "claude",
        policy: {
          autoFallbackEnabled: true,
          waitOnAllExhaustedEnabled: true,
          prioritizeEarliestWeeklyReset: false,
        },
        workspaceOrders: {},
        accounts: [
          {
            id: "default-claude",
            provider: "claude",
            label: "Claude Max",
            kind: "default_cli",
            enabled: true,
            status: "ready",
            cooldownUntil: null,
            lastError: null,
            accountHint: "~/.claude",
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-23T09:50:00.000Z",
          },
          {
            id: "claude-work",
            provider: "claude",
            label: "Claude Work",
            kind: "isolated",
            enabled: true,
            status: "cooldown",
            cooldownUntil: "2026-12-23T10:15:30.000Z",
            lastError: "Quota limit reached",
            accountHint: "isolated",
            createdAt: "2026-12-21T00:00:00.000Z",
            updatedAt: "2026-12-23T09:55:00.000Z",
          },
          {
            id: "claude-expired",
            provider: "claude",
            label: "Claude Expired",
            kind: "isolated",
            enabled: true,
            status: "reauth_required",
            cooldownUntil: null,
            lastError: "Token expired",
            accountHint: "isolated",
            createdAt: "2026-12-21T00:00:00.000Z",
            updatedAt: "2026-12-23T09:56:00.000Z",
          },
          {
            id: "claude-paused",
            provider: "claude",
            label: "Claude Paused",
            kind: "isolated",
            enabled: false,
            status: "ready",
            cooldownUntil: null,
            lastError: null,
            accountHint: "isolated",
            createdAt: "2026-12-21T00:00:00.000Z",
            updatedAt: "2026-12-23T09:57:00.000Z",
          },
        ],
      },
      codex: {
        provider: "codex",
        policy: {
          autoFallbackEnabled: false,
          waitOnAllExhaustedEnabled: true,
          prioritizeEarliestWeeklyReset: false,
        },
        workspaceOrders: {},
        accounts: [
          {
            id: "default-codex",
            provider: "codex",
            label: "Codex Pro",
            kind: "default_cli",
            enabled: true,
            status: "ready",
            cooldownUntil: null,
            lastError: null,
            accountHint: "~/.codex",
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-23T09:50:00.000Z",
          },
        ],
      },
      gemini: {
        provider: "gemini",
        policy: {
          autoFallbackEnabled: true,
          waitOnAllExhaustedEnabled: false,
          prioritizeEarliestWeeklyReset: false,
        },
        workspaceOrders: {},
        accounts: [],
      },
    },
  };
}

function renderPanel(overrides?: {
  accountsState?: AccountsState;
  usageAccounts?: readonly UsageAccount[];
  activeProvider?: "claude" | "codex" | "gemini" | "antigravity";
  onboardingSessions?: AccountOnboardingSession[];
  error?: string | null;
  unavailableReason?: string | null;
  cliSettingsNode?: ReactNode;
  catalog?: { selected: boolean; content: ReactNode; onSelect: () => void };
  custom?: { selected: boolean; content: ReactNode; onSelect: () => void };
}) {
  return renderToStaticMarkup(
    <ProvidersAccountsPanel
      catalog={overrides?.catalog}
      custom={overrides?.custom}
      accountsState={overrides?.accountsState ?? buildSampleState()}
      usageAccounts={overrides?.usageAccounts}
      onboardingSessions={overrides?.onboardingSessions ?? []}
      activeProvider={overrides?.activeProvider ?? "claude"}
      removingAccountIds={new Set()}
      loading={false}
      unavailableReason={overrides?.unavailableReason ?? null}
      error={overrides?.error ?? null}
      notice={null}
      nowMs={NOW}
      highlightedControlId={null}
      cliSettingsNode={overrides?.cliSettingsNode ?? <div data-testid="cli-slot">CLI slot</div>}
      cliSummaryBadge="4 models"
      cliOpen={false}
      onCliOpenChange={vi.fn()}
      onSelectProvider={vi.fn()}
      onUpdatePolicy={vi.fn()}
      onReorder={vi.fn()}
      onToggleEnabled={vi.fn()}
      onRenameAlias={vi.fn()}
      onRetryCooldown={vi.fn()}
      onStartReauth={vi.fn()}
      onRemoveAccount={vi.fn()}
      onStartOnboarding={vi.fn()}
      onSubmitOnboardingInput={vi.fn()}
      onCancelOnboarding={vi.fn()}
      onDismissOnboarding={vi.fn()}
      onDiscoverDefault={vi.fn()}
      onDismissMessage={vi.fn()}
    />,
  );
}

describe("ProvidersAccountsPanel rendering", () => {
  it("renders all three vendor tabs and selects the active tab", () => {
    const html = renderPanel({ activeProvider: "codex" });
    expect(html).toContain("Claude Code");
    expect(html).toContain("Codex / GPT");
    expect(html).toContain("Gemini CLI");
    expect(html).toContain("Codex Pro");
    expect(html).not.toContain("Claude Max");
    expect(html.match(/<button[^>]*aria-selected="true"[^>]*>/g)).toEqual([
      expect.stringContaining('id="pa-tab-codex"'),
    ]);
  });

  it("shows Antigravity accounts before Gemini CLI and keeps CLI settings", () => {
    const html = renderPanel({
      activeProvider: "antigravity",
      cliSettingsNode: <p>agy settings</p>,
    });
    expect(html.match(/<button[^>]*aria-selected="true"[^>]*>/g)).toEqual([
      expect.stringContaining('id="pa-tab-antigravity"'),
    ]);
    expect(html).toContain("agy settings");
    expect(html).toContain("Add Antigravity account");
    expect(html).toContain("Auto-fallback on quota limit");
    expect(html).toContain("Wait &amp; auto-resume");
    expect([...html.matchAll(/id="pa-tab-([a-z]+)"/g)].map((match) => match[1]))
      .toEqual(["claude", "codex", "antigravity", "gemini"]);
  });

  it("renders Active, Cooldown with countdown and Retry, Re-login needed with Re-auth, and Disabled badges", () => {
    const html = renderPanel({ activeProvider: "claude" });
    expect(html).toContain("Active");
    expect(html).toContain("Cooldown · 15m 30s");
    expect(html).toContain("Retry");
    expect(html).toContain("Re-login needed");
    expect(html).toContain("Re-auth");
    expect(html).toContain("Disabled");
    expect(html).toContain("Auto-fallback on quota limit");
    expect(html).toContain("Wait &amp; auto-resume when all exhausted");
  });

  it("renders onboarding OAuth URL, device code, manual PKCE prompt, and Cancel button", () => {
    const html = renderPanel({
      activeProvider: "codex",
      onboardingSessions: [
        {
          sessionId: "onb-1",
          accountId: "codex-2",
          provider: "codex",
          label: "Codex Work",
          mode: "device_auth",
          isReauth: false,
          status: "awaiting_user",
          authUrl: "https://auth.openai.com/codex/device",
          deviceCode: "WXYZ-4829",
          awaitingCodeInput: false,
          promptMessage: "Enter code in browser",
          signInCommand: null,
          error: null,
          startedAt: "2026-12-23T09:59:00.000Z",
          expiresAt: "2026-12-23T10:04:00.000Z",
          updatedAt: "2026-12-23T09:59:10.000Z",
        },
      ],
    });
    expect(html).toContain("https://auth.openai.com/codex/device");
    expect(html).toContain("WXYZ-4829");
    expect(html).toContain("Cancel");
    expect(html).not.toContain("Submit");

    const pkceHtml = renderPanel({
      activeProvider: "claude",
      onboardingSessions: [
        {
          sessionId: "onb-2",
          accountId: "claude-expired",
          provider: "claude",
          label: "Claude Expired",
          mode: "manual_code",
          isReauth: true,
          status: "awaiting_user",
          authUrl: "https://claude.ai/oauth/authorize",
          deviceCode: null,
          awaitingCodeInput: true,
          promptMessage: null,
          signInCommand: null,
          error: null,
          startedAt: "2026-12-23T09:59:00.000Z",
          expiresAt: "2026-12-23T10:04:00.000Z",
          updatedAt: "2026-12-23T09:59:10.000Z",
        },
      ],
    });
    expect(pkceHtml).toContain("then paste the code below");
    expect(pkceHtml).toContain("Submit");
  });

  it("renders empty state when a vendor has no accounts and error banner on 403 loopback block", () => {
    const emptyHtml = renderPanel({ activeProvider: "gemini" });
    expect(emptyHtml).toContain("No Gemini CLI accounts connected yet");
    expect(emptyHtml).toContain("Scan default CLI");

    const errHtml = renderPanel({
      activeProvider: "claude",
      error: "Managing provider accounts is restricted to local loopback clients",
    });
    expect(errHtml).toContain("restricted to local loopback clients");
  });

  it("shows Prioritize earliest weekly reset for weekly-quota providers, hides it for gemini, and highlights earliest-reset account", () => {
    const geminiHtml = renderPanel({ activeProvider: "gemini" });
    expect(geminiHtml).not.toContain("Prioritize earliest weekly reset");

    const nowMs = Date.parse("2026-12-23T10:00:00.000Z");
    const hour = 3_600_000;
    const day = 24 * hour;
    const base = buildSampleState();
    base.providers.antigravity = {
      provider: "antigravity",
      policy: {
        autoFallbackEnabled: true,
        waitOnAllExhaustedEnabled: true,
        prioritizeEarliestWeeklyReset: true,
      },
      accounts: [
        {
          id: "def",
          provider: "antigravity",
          label: "Antigravity Default",
          kind: "default_cli",
          enabled: true,
          status: "ready",
          cooldownUntil: null,
          lastError: null,
          accountHint: null,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
        {
          id: "soon",
          provider: "antigravity",
          label: "Work",
          kind: "isolated",
          enabled: true,
          status: "ready",
          cooldownUntil: null,
          lastError: null,
          accountHint: null,
          createdAt: "2026-12-21T00:00:00.000Z",
          updatedAt: "2026-12-21T00:00:00.000Z",
        },
      ],
      workspaceOrders: {},
    };

    const html = renderPanel({
      accountsState: base,
      activeProvider: "antigravity",
      usageAccounts: [
        {
          provider: "antigravity",
          accountId: "def",
          label: "Antigravity Default",
          status: "ready",
          windows: [
            {
              id: "gemini-weekly",
              label: "Gemini · Weekly",
              periodMinutes: 10080,
              remaining: 49,
              resetsAt: nowMs + 3 * day + 11 * hour,
              observedAt: nowMs,
              history: [],
              runsOutAt: null,
            },
          ],
        },
        {
          provider: "antigravity",
          accountId: "soon",
          label: "Work",
          status: "ready",
          windows: [
            {
              id: "gemini-weekly",
              label: "Gemini · Weekly",
              periodMinutes: 10080,
              remaining: 100,
              resetsAt: nowMs + day + 4 * hour,
              observedAt: nowMs,
              history: [],
              runsOutAt: null,
            },
          ],
        },
      ],
    });
    expect(html).toContain("Prioritize earliest weekly reset");
    expect(html).toContain("#2 Work");
    expect(html).toContain("Weekly resets in 1d 4h");
    expect(html).toContain("Weekly resets in 3d 11h");
    expect(html).toContain("Drag accounts to set the manual tie-breaker order");
  });
});

describe("Custom agents tab", () => {
  const custom = { selected: false, content: <p>custom agents here</p>, onSelect: vi.fn() };
  const tabs = (html: string) => [...html.matchAll(/id="pa-tab-([a-z]+)"/g)].map((match) => match[1]);

  it("follows the provider tabs and shows only its own content when selected", () => {
    const closed = renderPanel({ custom });
    expect(tabs(closed)).toEqual(["claude", "codex", "antigravity", "gemini", "custom"]);
    expect(closed).not.toContain("custom agents here");

    const html = renderPanel({ custom: { ...custom, selected: true } });
    expect(html).toContain("custom agents here");
    expect(html).not.toContain("Claude Max");
    expect(html).not.toContain("CLI slot");
    expect(html.match(/<button[^>]*aria-selected="true"[^>]*>/g)).toEqual([
      expect.stringContaining('id="pa-tab-custom"'),
    ]);
  });

  it("offers Catalog next to Custom and keeps the local editor off paired devices", () => {
    const catalog = { selected: true, content: <p>agent catalog here</p>, onSelect: vi.fn() };
    const local = renderPanel({ custom, catalog });
    expect(tabs(local).slice(-2)).toEqual(["custom", "catalog"]);
    expect(local).toContain('aria-labelledby="pa-tab-catalog"');
    expect(local).not.toContain("CLI slot");
    const paired = renderPanel({ custom, catalog, unavailableReason: "Managed on your Mac." });
    expect(paired).toContain("agent catalog here");
    expect(paired).not.toContain("custom agents here");
    expect(tabs(paired)).not.toContain("custom");
  });

  it("is absent away from the host", () => {
    const html = renderPanel({
      custom: { ...custom, selected: true },
      unavailableReason: "Managed on your Mac.",
    });
    expect(tabs(html)).not.toContain("custom");
    expect(html).not.toContain("custom agents here");
  });
});
