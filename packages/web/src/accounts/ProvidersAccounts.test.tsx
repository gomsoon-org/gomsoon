import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createEmptyAccountsState } from "./accounts-state";
import { createAccountsStore, type AccountsApi } from "./accounts-store";
import { ProvidersAccounts } from "./ProvidersAccounts";

function renderWithLocalAccount(unavailableReason: string | null): string {
  const accounts = createEmptyAccountsState();
  accounts.providers.claude.accounts = [
    {
      id: "local",
      provider: "claude",
      label: "Local Mac account",
      kind: "isolated",
      enabled: true,
      status: "ready",
      cooldownUntil: null,
      lastError: null,
      accountHint: null,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-23T09:00:00.000Z",
    },
  ];
  const store = createAccountsStore({} as AccountsApi);
  store.receiveHello({ accounts, onboardingSessions: [] });
  return renderToStaticMarkup(
    <ProvidersAccounts
      store={store}
      unavailableReason={unavailableReason}
      activeProvider="claude"
      highlightedControlId={null}
      cliSettingsNode="CLI slot"
      cliSummaryBadge={null}
      cliOpen={false}
      onCliOpenChange={vi.fn()}
      onSelectProvider={vi.fn()}
    />,
  );
}

describe("ProvidersAccounts", () => {
  it("hides this machine's accounts and account actions while they are unavailable", () => {
    expect(renderWithLocalAccount(null)).toContain("Local Mac account");

    const html = renderWithLocalAccount("Managed on Studio Mac");
    expect(html).toContain("Managed on Studio Mac");
    expect(html).toContain("CLI slot");
    expect(html).not.toContain("Local Mac account");
    expect(html).not.toContain("Add Claude account");
    expect(html).not.toContain("accounts ready");
  });
});
