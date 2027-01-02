import { describe, expect, it, vi } from "vitest";
import { createPluginRegistrar } from "./registration.js";
import { PLUGIN_SANDBOX_CHANNEL, parseGuestMessage } from "./sandbox-protocol.js";
import { ui } from "./ui.js";

function makeRegistrar() {
  return createPluginRegistrar({
    pluginId: "sdk-v2-test",
    pluginName: "SDK v2 Test",
    ui,
    isLive: () => true,
    request: vi.fn(async () => null),
    subscribe: vi.fn(() => () => {}),
    useRequest: vi.fn(() => ({ data: undefined, error: null, loading: false, reload: () => {} })),
    onAction: vi.fn(),
  });
}

describe("Plugin SDK v2 isolated UI slots", () => {
  it("registers workbench tabs, overlays, custom tool renderers, and sidebar badges", () => {
    const registrar = makeRegistrar();
    const Dummy = () => null;

    registrar.app.workbench.addTab({ id: "notes", title: "Scratchpad", component: Dummy });
    registrar.app.overlays.add({ id: "git-pill", title: "Git Summary", component: Dummy, defaultCollapsed: true });
    registrar.app.chat.addToolRenderer({
      id: "deploy-card",
      title: "Deploy Card",
      toolNames: ["deploy_verify"],
      component: Dummy,
    });
    registrar.app.sidebar.addStatusBadge({ id: "branch-badge", title: "Branch", component: Dummy });
    registrar.close();

    const manifest = registrar.manifest();
    expect(manifest.workbenchTabs).toEqual([{ id: "notes", title: "Scratchpad" }]);
    expect(manifest.overlays).toEqual([{ id: "git-pill", title: "Git Summary", defaultCollapsed: true }]);
    expect(manifest.toolRenderers).toEqual([
      { id: "deploy-card", title: "Deploy Card", toolNames: ["deploy_verify"] },
    ]);
    expect(manifest.sidebarBadges).toEqual([{ id: "branch-badge", title: "Branch" }]);

    // Validate through the strict allowlisted guest-to-host protocol parser.
    const parsed = parseGuestMessage(
      {
        channel: PLUGIN_SANDBOX_CHANNEL,
        token: "tok-123",
        type: "guest:ready",
        manifest,
      },
      "tok-123",
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.type === "guest:ready" && parsed.manifest.workbenchTabs).toEqual([
      { id: "notes", title: "Scratchpad" },
    ]);
    expect(parsed?.type === "guest:ready" && parsed.manifest.sidebarBadges).toEqual([
      { id: "branch-badge", title: "Branch" },
    ]);
  });

  it("rejects duplicate IDs, empty toolNames, and late registrations after entry closes", () => {
    const registrar = makeRegistrar();
    const Dummy = () => null;

    registrar.app.workbench.addTab({ id: "notes", title: "Notes", component: Dummy });
    expect(() => registrar.app.workbench.addTab({ id: "notes", title: "Dup", component: Dummy })).toThrow(
      /used twice/,
    );
    expect(() =>
      registrar.app.chat.addToolRenderer({ id: "bad", title: "Bad", toolNames: [], component: Dummy }),
    ).toThrow(/1 to 50 valid tool names/);

    registrar.close();
    expect(() =>
      registrar.app.sidebar.addStatusBadge({ id: "late", title: "Late", component: Dummy }),
    ).toThrow(/while its entry runs/);
  });

  it("accepts v0.3 guest:ready manifests that omit v2 slot arrays", () => {
    const parsed = parseGuestMessage(
      {
        channel: PLUGIN_SANDBOX_CHANNEL,
        token: "tok-v03",
        type: "guest:ready",
        manifest: {
          screens: [{ id: "main", title: "Main" }],
          settingsCount: 0,
          cardsCount: 1,
          controlsCount: 0,
          sources: [],
          commands: [],
        },
      },
      "tok-v03",
    );
    expect(parsed).not.toBeNull();
    if (parsed?.type === "guest:ready") {
      expect(parsed.manifest.workbenchTabs).toEqual([]);
      expect(parsed.manifest.overlays).toEqual([]);
      expect(parsed.manifest.toolRenderers).toEqual([]);
      expect(parsed.manifest.sidebarBadges).toEqual([]);
    }
  });
});
