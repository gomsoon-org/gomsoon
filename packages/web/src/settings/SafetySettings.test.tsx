// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema, type HostSafetyConfig, type RedactedDaemonConfig } from "@gomsoon/protocol";
import { SafetySettings } from "./SafetySettings";

function makeConfig(safety?: Partial<HostSafetyConfig>): RedactedDaemonConfig {
  const base = DaemonConfigSchema.parse({});
  return {
    ...base,
    providers: {},
    safety: {
      ...base.safety,
      ...safety,
    },
  };
}

describe("SafetySettings", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("renders rules, adds/deletes a rule, toggles workspace auto-review, and updates loop guard", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let serverConfig = makeConfig({
      permissionRules: [
        {
          id: "r-1",
          enabled: true,
          effect: "deny",
          category: "command",
          commandPattern: "rm -rf*",
        },
      ],
      autoReview: {
        provider: null,
        model: null,
        timeoutMs: 15_000,
        enabledWorkspaces: ["/Users/dev/api-server"],
      },
      loopGuard: {
        enabled: true,
        maxConsecutiveFailures: 3,
      },
    });

    const patchBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as { safety?: Partial<HostSafetyConfig> };
          patchBodies.push(body);
          serverConfig = makeConfig({
            permissionRules: body.safety?.permissionRules ?? serverConfig.safety.permissionRules,
            autoReview: { ...serverConfig.safety.autoReview, ...(body.safety?.autoReview ?? {}) },
            loopGuard: { ...serverConfig.safety.loopGuard, ...(body.safety?.loopGuard ?? {}) },
          });
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ config: serverConfig }),
        };
      }),
    );

    const onConfigSynced = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <SafetySettings
          rowClass={(id) => `gm-setting-row ${id}`}
          workspaces={[
            {
              id: "ws-1",
              name: "api-server",
              cwd: "/Users/dev/api-server",
              createdAt: "2027-01-01T00:00:00.000Z",
              updatedAt: "2027-01-01T00:00:00.000Z",
            },
            {
              id: "ws-2",
              name: "web-client",
              cwd: "/Users/dev/web-client",
              createdAt: "2027-01-01T00:00:00.000Z",
              updatedAt: "2027-01-01T00:00:00.000Z",
            },
          ]}
          liveSafety={serverConfig.safety}
          onConfigSynced={onConfigSynced}
        />,
      );
    });

    expect(container.textContent).toContain("rm -rf*");
    expect(container.textContent).toContain("/Users/dev/api-server");
    expect(container.textContent).toContain("/Users/dev/web-client");

    // Add a new rule
    const cmdInput = container.querySelector<HTMLInputElement>('input[aria-label="Command pattern"]')!;
    const form = container.querySelector("form")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(cmdInput, "git push --force*");
      cmdInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(container.textContent).toContain("git push --force*");
    expect(onConfigSynced).toHaveBeenCalled();

    // Delete the first rule
    const deleteButtons = [...container.querySelectorAll<HTMLButtonElement>("button.gm-safety-del-btn")];
    expect(deleteButtons).toHaveLength(2);
    await act(async () => {
      deleteButtons[0]!.click();
    });
    expect(container.textContent).not.toContain("rm -rf*");
    expect(container.textContent).toContain("git push --force*");

    // Toggle opt-in workspace auto-review for web-client
    const wsSwitch = container.querySelector<HTMLInputElement>(
      'input[role="switch"][aria-label="Auto-review permissions in /Users/dev/web-client"]',
    )!;
    await act(async () => {
      wsSwitch.click();
    });
    expect(serverConfig.safety.autoReview.enabledWorkspaces).toEqual([
      "/Users/dev/api-server",
      "/Users/dev/web-client",
    ]);

    // Toggle loop guard off
    const loopSwitch = container.querySelector<HTMLInputElement>(
      'input[role="switch"][aria-label="Pause repeated identical failures"]',
    )!;
    await act(async () => {
      loopSwitch.click();
    });
    expect(serverConfig.safety.loopGuard.enabled).toBe(false);

    act(() => root.unmount());
  });
});
