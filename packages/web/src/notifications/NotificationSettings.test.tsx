// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PairedPhoneNotification, RedactedDaemonConfig } from "@gomsoon/protocol";

const apiMocks = vi.hoisted(() => ({
  fetchDaemonConfig: vi.fn(),
  patchDaemonConfig: vi.fn(),
  sendTestNotification: vi.fn(),
  fetchPairedPhoneNotifications: vi.fn(),
  patchPairedPhoneNotifications: vi.fn(),
}));

vi.mock("../api", () => apiMocks);

import { NotificationSettings } from "./NotificationSettings";

let host: HTMLDivElement;
let root: Root;

const baseConfig = (enabled = true): RedactedDaemonConfig =>
  ({
    notifications: {
      enabled,
      finished: false,
      failed: true,
      permission: true,
      agentMessages: true,
      pluginMessages: true,
    },
  }) as RedactedDaemonConfig;

const flush = () => act(async () => { await Promise.resolve(); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("NotificationSettings", () => {
  it("shows an empty state under Phones when no phone is paired", async () => {
    apiMocks.fetchDaemonConfig.mockResolvedValue(baseConfig(true));
    apiMocks.fetchPairedPhoneNotifications.mockResolvedValue({ phones: [] });

    await act(async () => {
      root.render(<NotificationSettings rowClass={() => "gm-setting-row"} onConfigSynced={vi.fn()} />);
    });
    await flush();

    expect(host.textContent).toContain("Phones");
    expect(host.textContent).toContain("No paired phones");
  });

  it("renders per-phone Only when away from Mac switches and keeps them interactive when Mac notifications are off", async () => {
    const phones: PairedPhoneNotification[] = [
      {
        deviceId: "dev-1",
        name: "Galaxy S25",
        preferences: {
          enabled: true,
          finished: false,
          failed: true,
          permission: true,
          agentMessages: true,
          pluginMessages: true,
          onlyWhenAway: true,
        },
      },
      {
        deviceId: "dev-2",
        name: "iPhone",
        preferences: {
          enabled: false,
          finished: false,
          failed: true,
          permission: true,
          agentMessages: true,
          pluginMessages: true,
          onlyWhenAway: false,
        },
      },
    ];
    apiMocks.fetchDaemonConfig.mockResolvedValue(baseConfig(false));
    apiMocks.fetchPairedPhoneNotifications.mockResolvedValue({ phones });
    apiMocks.patchPairedPhoneNotifications.mockResolvedValue({
      deviceId: "dev-1",
      preferences: { ...phones[0]!.preferences, onlyWhenAway: false },
    });

    await act(async () => {
      root.render(<NotificationSettings rowClass={() => "gm-setting-row"} onConfigSynced={vi.fn()} />);
    });
    await flush();

    const galaxyToggle = host.querySelector(
      'input[role="switch"][aria-label="Galaxy S25 — Only when away from Mac"]',
    ) as HTMLInputElement | null;
    const iphoneToggle = host.querySelector(
      'input[role="switch"][aria-label="iPhone — Only when away from Mac"]',
    ) as HTMLInputElement | null;

    expect(galaxyToggle).not.toBeNull();
    expect(iphoneToggle).not.toBeNull();
    expect(galaxyToggle!.checked).toBe(true);
    expect(galaxyToggle!.disabled).toBe(false);
    expect(iphoneToggle!.checked).toBe(false);

    await act(async () => {
      galaxyToggle!.click();
    });
    await flush();

    expect(apiMocks.patchPairedPhoneNotifications).toHaveBeenCalledWith("dev-1", {
      onlyWhenAway: false,
    });
    expect(galaxyToggle!.checked).toBe(false);
  });
});
