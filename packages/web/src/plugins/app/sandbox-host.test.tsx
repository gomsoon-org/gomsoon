// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IsolatedPluginFrame, createIframeControllerRunner } from "./sandbox-host.js";
import { PLUGIN_SANDBOX_CHANNEL } from "./sandbox-protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function extractToken(srcdoc: string): string {
  const match = /__GOMSOON_SANDBOX_TOKEN__\s*=\s*"([^"]+)"/.exec(srcdoc);
  if (!match?.[1]) throw new Error("Missing sandbox token in srcdoc");
  return match[1];
}

describe("IsolatedPluginFrame", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    document.documentElement.removeAttribute("data-theme");
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it("isolates plugin UI in a sandboxed iframe without allow-same-origin and keeps host CSS unaffected", () => {
    act(() => {
      root.render(
        <div>
          <div className="host-chat" style={{ color: "rgb(243, 244, 246)" }}>
            Chat stays intact
          </div>
          <IsolatedPluginFrame
            pluginId="demo"
            pluginName="Demo"
            code="module.exports.default = () => {};"
            surface={{ kind: "screen", id: "main" }}
            request={async () => null}
            onAction={() => {}}
          />
        </div>,
      );
    });

    const iframe = host.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe?.srcdoc).toContain("default-src 'none'");

    // Injecting hostile CSS into the iframe's own document cannot affect host elements.
    const iframeDoc = iframe?.contentDocument;
    expect(iframeDoc).not.toBeNull();
    const hostile = iframeDoc!.createElement("style");
    hostile.textContent = ".host-chat { color: rgb(255, 0, 0) !important; display: none !important; }";
    iframeDoc!.head.appendChild(hostile);
    const chatEl = host.querySelector(".host-chat") as HTMLElement;
    expect(getComputedStyle(chatEl).color).toBe("rgb(243, 244, 246)");
    expect(getComputedStyle(chatEl).display).not.toBe("none");
  });

  it("completes allowlisted RPC round-trip, ignores spoofed messages, and syncs theme changes", async () => {
    const request = vi.fn(async (name: string, input: unknown) => ({ ok: true, name, input }));
    const onAction = vi.fn();

    act(() => {
      root.render(
        <IsolatedPluginFrame
          pluginId="demo"
          pluginName="Demo"
          code="module.exports.default = () => {};"
          surface={{ kind: "card", index: 0, agentId: "agent-1" }}
          request={request}
          onAction={onAction}
        />,
      );
    });

    const iframe = host.querySelector("iframe")!;
    const token = extractToken(iframe.srcdoc);
    const posted: unknown[] = [];
    const fakeWindow = {
      postMessage: (msg: unknown) => posted.push(msg),
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeWindow, configurable: true });

    // Boot -> host sends host:init with theme
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:boot" },
        }),
      );
    });
    expect(posted.some((m) => (m as { type?: string }).type === "host:init")).toBe(true);

    // Spoofed token is ignored
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: { channel: PLUGIN_SANDBOX_CHANNEL, token: "wrong", type: "guest:action", action: "toast", text: "hacked" },
        }),
      );
    });
    expect(onAction).not.toHaveBeenCalled();

    // Allowlisted RPC round-trip
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:rpc-request", callId: "r1", name: "list", input: { page: 1 } },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledWith("list", { page: 1 });
    expect(posted).toContainEqual(
      expect.objectContaining({
        channel: PLUGIN_SANDBOX_CHANNEL,
        type: "host:rpc-response",
        callId: "r1",
        ok: true,
        result: { ok: true, name: "list", input: { page: 1 } },
      }),
    );

    // Resize updates iframe height
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:resize", height: 184 },
        }),
      );
    });
    expect(iframe.style.height).toBe("184px");

    // Host theme switch pushes host:theme
    await act(async () => {
      document.documentElement.setAttribute("data-theme", "light");
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(posted).toContainEqual(
      expect.objectContaining({
        channel: PLUGIN_SANDBOX_CHANNEL,
        type: "host:theme",
        theme: expect.objectContaining({ scheme: "light" }),
      }),
    );
  });

  it("contains fatal plugin errors with a reload button while leaving chat UI intact", () => {
    act(() => {
      root.render(
        <div>
          <div className="host-chat">Chat stays responsive</div>
          <IsolatedPluginFrame
            pluginId="buggy"
            pluginName="Buggy"
            code="module.exports.default = () => {};"
            surface={{ kind: "screen", id: "main" }}
            request={async () => null}
            onAction={() => {}}
          />
        </div>,
      );
    });

    const iframe = host.querySelector("iframe")!;
    const token1 = extractToken(iframe.srcdoc);
    const fakeWindow = { postMessage: () => {} } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeWindow, configurable: true });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token: token1,
            type: "guest:error",
            source: "render",
            fatal: true,
            message: "Too many re-renders",
          },
        }),
      );
    });

    expect(host.querySelector("iframe")).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Too many re-renders");
    expect(host.querySelector(".host-chat")?.textContent).toBe("Chat stays responsive");

    // Clicking Reload mounts a fresh iframe with a new token
    const reloadBtn = Array.from(host.querySelectorAll("button")).find((b) => /reload/i.test(b.textContent ?? ""));
    expect(reloadBtn).toBeDefined();
    act(() => reloadBtn!.click());

    const reloaded = host.querySelector("iframe");
    expect(reloaded).not.toBeNull();
    expect(extractToken(reloaded!.srcdoc)).not.toBe(token1);
  });

  it("contains unresponsive plugins via init timeout and heartbeat watchdog", () => {
    vi.useFakeTimers();

    act(() => {
      root.render(
        <IsolatedPluginFrame
          pluginId="frozen"
          pluginName="Frozen"
          code="module.exports.default = () => {};"
          surface={{ kind: "card", index: 0, agentId: "agent-1" }}
          request={async () => null}
          onAction={() => {}}
          initTimeoutMs={200}
          heartbeatIntervalMs={150}
          heartbeatTimeoutMs={100}
        />,
      );
    });

    // Never sends guest:ready -> init timeout triggers recoverable fallback
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("timed out");

    // Reload -> send guest:ready -> then stop answering pings -> heartbeat timeout triggers fallback
    const reloadBtn = Array.from(host.querySelectorAll("button")).find((b) => /reload/i.test(b.textContent ?? ""))!;
    act(() => reloadBtn.click());

    const iframe = host.querySelector("iframe")!;
    const token = extractToken(iframe.srcdoc);
    const fakeWindow = { postMessage: () => {} } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeWindow, configurable: true });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token,
            type: "guest:ready",
            manifest: { screens: [], settingsCount: 0, cardsCount: 1, controlsCount: 0, sources: [], commands: [] },
          },
        }),
      );
    });
    expect(host.querySelector("iframe")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("stopped responding");
  });

  it("forwards allowlisted modifier shortcuts only when focused and sizes control frames by width", () => {
    const keys: Array<{ key: string; metaKey: boolean; repeat: boolean }> = [];
    const onKeyDown = (event: KeyboardEvent) =>
      keys.push({ key: event.key, metaKey: event.metaKey, repeat: event.repeat });
    host.addEventListener("keydown", onKeyDown);

    act(() => {
      root.render(
        <IsolatedPluginFrame
          pluginId="snippets"
          pluginName="Snippets"
          code="module.exports.default = () => {};"
          surface={{ kind: "control", index: 0, agentId: "agent-1" }}
          request={async () => null}
          onAction={() => {}}
        />,
      );
    });

    const iframe = host.querySelector("iframe")!;
    const token = extractToken(iframe.srcdoc);
    const fakeWindow = { postMessage: () => {} } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeWindow, configurable: true });

    // Unfocused iframe cannot forge host shortcuts (F3).
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token,
            type: "guest:key",
            key: { key: "Enter", code: "Enter", ctrlKey: false, metaKey: true, shiftKey: false, altKey: false, repeat: false },
          },
        }),
      );
    });
    expect(keys).toEqual([]);

    // Focusing the iframe allows forwarding.
    iframe.tabIndex = 0;
    iframe.focus();
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:resize", height: 34, width: 128 },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token,
            type: "guest:key",
            key: { key: "Enter", code: "Enter", ctrlKey: false, metaKey: true, shiftKey: false, altKey: false, repeat: false },
          },
        }),
      );
    });

    expect(iframe.style.height).toBe("34px");
    expect(iframe.style.width).toBe("128px");
    expect(keys).toEqual([{ key: "Enter", metaKey: true, repeat: false }]);
    host.removeEventListener("keydown", onKeyDown);
  });

  it("keeps a live frame running when the parent re-renders with new inline callbacks (F1)", () => {
    vi.useFakeTimers();
    const posted: unknown[] = [];

    const renderFrame = (tick: number) => {
      act(() => {
        root.render(
          <IsolatedPluginFrame
            pluginId="cards"
            pluginName="Cards"
            code="module.exports.default = () => {};"
            surface={{ kind: "card", index: 0, agentId: "agent-1" }}
            epoch={tick}
            request={async () => null}
            onAction={() => {}}
            subscribeEvents={() => () => {}}
            onRegisterInvoker={() => {}}
            initTimeoutMs={200}
            heartbeatIntervalMs={0}
          />,
        );
      });
    };

    renderFrame(1);
    const iframe = host.querySelector("iframe")!;
    const token = extractToken(iframe.srcdoc);
    const fakeWindow = { postMessage: (msg: unknown) => posted.push(msg) } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeWindow, configurable: true });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token,
            type: "guest:ready",
            manifest: { screens: [], settingsCount: 0, cardsCount: 1, controlsCount: 0, sources: [], commands: [] },
          },
        }),
      );
    });

    // Re-render parent multiple times with fresh inline callbacks and advance past initTimeoutMs.
    renderFrame(2);
    renderFrame(3);
    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(posted.some((m) => (m as { type?: string }).type === "host:dispose")).toBe(false);
    expect(host.querySelector("iframe")).toBe(iframe);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps zero-height card frames rendered (no display:none) so later content can grow (F24) and strips iframe-width media queries (F10)", () => {
    act(() => {
      root.render(
        <IsolatedPluginFrame
          pluginId="confirm"
          pluginName="Confirm"
          code="module.exports.default = () => {};"
          surface={{ kind: "card", index: 0, agentId: "agent-1" }}
          request={async () => null}
          onAction={() => {}}
        />,
      );
    });

    const iframe = host.querySelector("iframe")!;
    const wrap = iframe.parentElement as HTMLElement;
    const token = extractToken(iframe.srcdoc);
    const fakeWindow = { postMessage: () => {} } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeWindow, configurable: true });

    // Guest CSS uses :root[data-narrow] instead of iframe-width @media (max-width: 860px).
    expect(iframe.srcdoc).toContain(':root[data-narrow="true"]');
    expect(iframe.srcdoc).not.toContain("@media (max-width: 860px)");

    // Empty card reports height 0 -> stays rendered (not display:none) so ResizeObserver still fires.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:resize", height: 0 },
        }),
      );
    });
    expect(wrap.style.display).not.toBe("none");
    expect(iframe.style.height).toBe("0px");

    // Later question arrives -> expands to 120px cleanly.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: { channel: PLUGIN_SANDBOX_CHANNEL, token, type: "guest:resize", height: 120 },
        }),
      );
    });
    expect(iframe.style.height).toBe("120px");
  });

  it("removes controller iframe on guest:disposed ack or after the 250ms grace period (F33)", async () => {
    vi.useFakeTimers();
    const runner = createIframeControllerRunner({ initTimeoutMs: 500 });

    const startController = async (pluginId: string) => {
      const promise = runner({
        pluginId,
        pluginName: pluginId,
        code: "module.exports.default = () => {};",
        epoch: 1,
        request: async () => null,
        onAction: () => {},
      });
      const iframe = document.body.querySelector(`iframe[title="${pluginId} controller"]`) as HTMLIFrameElement;
      expect(iframe).not.toBeNull();
      const token = extractToken(iframe.srcdoc);
      const posted: unknown[] = [];
      const fakeWindow = { postMessage: (msg: unknown) => posted.push(msg) } as unknown as Window;
      Object.defineProperty(iframe, "contentWindow", { value: fakeWindow, configurable: true });
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeWindow,
          data: {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token,
            type: "guest:ready",
            manifest: { screens: [], settingsCount: 0, cardsCount: 0, controlsCount: 0, sources: [], commands: [] },
          },
        }),
      );
      const ctrl = await promise;
      return { ctrl, iframe, token, fakeWindow, posted };
    };

    // Case 1: immediate removal on guest:disposed ack
    const first = await startController("ctrl-ack");
    first.ctrl.dispose();
    expect(first.posted.some((m) => (m as { type?: string }).type === "host:dispose")).toBe(true);
    expect(document.body.contains(first.iframe)).toBe(true);
    window.dispatchEvent(
      new MessageEvent("message", {
        source: first.fakeWindow,
        data: { channel: PLUGIN_SANDBOX_CHANNEL, token: first.token, type: "guest:disposed" },
      }),
    );
    expect(document.body.contains(first.iframe)).toBe(false);

    // Case 2: fallback removal after 250ms when no ack arrives
    const second = await startController("ctrl-timeout");
    second.ctrl.dispose();
    expect(document.body.contains(second.iframe)).toBe(true);
    vi.advanceTimersByTime(300);
    expect(document.body.contains(second.iframe)).toBe(false);
  });
});
