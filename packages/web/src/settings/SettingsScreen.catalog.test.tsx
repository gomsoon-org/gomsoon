// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { accountsApi } from "../api";
import { createAccountsStore } from "../accounts/accounts-store";
import { SettingsScreen } from "./SettingsScreen";

it("lets the desktop browse the catalog while daemon settings are pending", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <SettingsScreen
        pluginsRevision={0} settingsItems={[]} liveConfig={null} livePairedDevices={null}
        liveRelayStatus={null} jumpTarget={null} accountsStore={createAccountsStore(accountsApi)}
        sidebarState={{
          version: 0, projectOrder: [], workspaceOrderByProject: {}, pinnedWorkspaceIds: [],
          workspaceSort: "updated", visibility: { showArchived: false, showEmptyProjects: true, compactMode: false },
        }}
        onBackToWorkspace={vi.fn()} onSidebarStateChange={vi.fn()} onConfigSynced={vi.fn()}
        onOpenCommandCenter={vi.fn()} onPairingLink={vi.fn()}
      />,
    ));
    const catalog = [...container.querySelectorAll("button")].find((node) => node.textContent === "Catalog");
    expect(catalog).toBeDefined();
    await act(async () => catalog!.click());
    expect(container.textContent).toContain("Cursor");
    expect(container.textContent).not.toContain("CLI binary, models");
    expect(container.querySelector('input[aria-label="Search agents"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
