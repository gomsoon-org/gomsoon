// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import guestScript from "virtual:gomsoon-plugin-sandbox-guest";
import { PLUGIN_SANDBOX_CHANNEL, parseGuestMessage, type GuestToHostMessage } from "./sandbox-protocol.js";
import { DARK_THEME_TOKENS, LIGHT_THEME_TOKENS } from "./theme.js";

describe("bundled sandbox guest runtime", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function bootInDom(token: string) {
    const root = document.createElement("div");
    root.id = "plugin-root";
    document.body.appendChild(root);

    const received: GuestToHostMessage[] = [];
    const fakeParent = {
      postMessage(data: unknown) {
        const parsed = parseGuestMessage(data, token);
        if (parsed) received.push(parsed);
      },
    } as unknown as Window;

    const origParent = Object.getOwnPropertyDescriptor(window, "parent");
    Object.defineProperty(window, "parent", { value: fakeParent, configurable: true });
    (window as { __GOMSOON_SANDBOX_TOKEN__?: string }).__GOMSOON_SANDBOX_TOKEN__ = token;

    const sendFromHost = (msg: Record<string, unknown>) => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeParent,
          data: { channel: PLUGIN_SANDBOX_CHANNEL, ...msg },
        }),
      );
    };

    cleanups.push(() => {
      sendFromHost({ type: "host:dispose" });
      root.remove();
      if (origParent) Object.defineProperty(window, "parent", origParent);
      delete (window as { __GOMSOON_SANDBOX_TOKEN__?: string }).__GOMSOON_SANDBOX_TOKEN__;
    });

    new Function(guestScript)();

    return { root, received, sendFromHost };
  }

  it("deletes the session token before plugin code runs, completes RPC round-trip, and syncs theme", async () => {
    const token = "guest-test-token-1";
    const { root, received, sendFromHost } = bootInDom(token);

    expect((window as { __GOMSOON_SANDBOX_TOKEN__?: string }).__GOMSOON_SANDBOX_TOKEN__).toBeUndefined();
    expect(received.some((m) => m.type === "guest:boot")).toBe(true);

    const pluginCode = `
      const React = require("react");
      module.exports.default = (app) => {
        if (window.__GOMSOON_SANDBOX_TOKEN__) throw new Error("token leaked");
        function Main() {
          const res = app.useRequest("greet", { who: "world" });
          return React.createElement("div", { id: "greeting" }, res.loading ? "loading" : String(res.data));
        }
        app.screens.add({ id: "main", title: "Main", component: Main });
      };
    `;

    sendFromHost({
      type: "host:init",
      pluginId: "greeter",
      pluginName: "Greeter",
      code: pluginCode,
      surface: { kind: "screen", id: "main" },
      theme: { scheme: "dark", narrow: false, tokens: DARK_THEME_TOKENS },
      epoch: 1,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));

    const ready = received.find((m) => m.type === "guest:ready");
    expect(ready).toBeDefined();
    if (ready?.type === "guest:ready") {
      expect(ready.manifest.screens).toEqual([{ id: "main", title: "Main" }]);
    }

    const rpcReq = received.find((m) => m.type === "guest:rpc-request");
    expect(rpcReq).toBeDefined();
    if (rpcReq?.type === "guest:rpc-request") {
      expect(rpcReq.name).toBe("greet");
      expect(rpcReq.input).toEqual({ who: "world" });
      sendFromHost({ type: "host:rpc-response", callId: rpcReq.callId, ok: true, result: "Hello isolated!" });
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(root.querySelector("#greeting")?.textContent).toBe("Hello isolated!");

    // Theme update applies to guest document
    sendFromHost({ type: "host:theme", theme: { scheme: "light", narrow: true, tokens: LIGHT_THEME_TOKENS } });
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.documentElement.getAttribute("data-narrow")).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--gm-canvas")).toBe(LIGHT_THEME_TOKENS["--gm-canvas"]);

    // Heartbeat ping -> pong
    sendFromHost({ type: "host:ping", pingId: 7 });
    expect(received).toContainEqual(expect.objectContaining({ type: "guest:pong", pingId: 7 }));
  });

  it("reports fatal render errors through guest:error without crashing the host", async () => {
    const token = "guest-test-token-2";
    const { received, sendFromHost } = bootInDom(token);

    const crashingPlugin = `
      module.exports.default = (app) => {
        function Crash() {
          throw new Error("render explosion");
        }
        app.screens.add({ id: "main", title: "Crash", component: Crash });
      };
    `;

    sendFromHost({
      type: "host:init",
      pluginId: "crasher",
      pluginName: "Crasher",
      code: crashingPlugin,
      surface: { kind: "screen", id: "main" },
      theme: { scheme: "dark", narrow: false, tokens: DARK_THEME_TOKENS },
      epoch: 1,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(received).toContainEqual(
      expect.objectContaining({
        type: "guest:error",
        source: "render",
        fatal: true,
        message: "render explosion",
      }),
    );
  });

  it("reports unhandled runtime errors as fatal, ignores ResizeObserver notices, and masks secrets in Markdown", async () => {
    const token = "guest-test-token-3";
    const { root, received, sendFromHost } = bootInDom(token);

    const secretPlugin = `
      const React = require("react");
      module.exports.default = (app) => {
        function Body() {
          return React.createElement(app.ui.Markdown, { text: "token: sk-proj-abcdefghijklmnopqrstuvwxyz123456" });
        }
        app.screens.add({ id: "main", title: "Secret", component: Body });
      };
    `;

    sendFromHost({
      type: "host:init",
      pluginId: "sec",
      pluginName: "Sec",
      code: secretPlugin,
      surface: { kind: "screen", id: "main" },
      theme: { scheme: "dark", narrow: false, tokens: DARK_THEME_TOKENS },
      epoch: 1,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(root.textContent).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz123456");

    window.dispatchEvent(new ErrorEvent("error", { message: "ResizeObserver loop completed with undelivered notifications." }));
    expect(received.some((m) => m.type === "guest:error")).toBe(false);

    window.dispatchEvent(new ErrorEvent("error", { error: new Error("uncaught boom"), message: "uncaught boom" }));

    expect(received).toContainEqual(
      expect.objectContaining({
        type: "guest:error",
        source: "runtime",
        fatal: true,
        message: "uncaught boom",
      }),
    );
  });

  it("allows entry-level subscribe/request data in visible surfaces while suppressing duplicate entry actions (F25)", async () => {
    const token = "guest-test-token-4";
    const { root, received, sendFromHost } = bootInDom(token);

    const pluginCode = `
      const React = require("react");
      module.exports.default = (app) => {
        let latest = "initial";
        const subs = new Set();
        app.toast("from-entry");
        app.subscribe("tick", (val) => {
          latest = String(val);
          app.toast("duplicate-toast");
          for (const s of subs) s();
        });
        function View() {
          const [, bump] = React.useState(0);
          React.useEffect(() => {
            const fn = () => bump((n) => n + 1);
            subs.add(fn);
            return () => subs.delete(fn);
          }, []);
          return React.createElement("div", { id: "val" }, latest);
        }
        app.screens.add({ id: "main", title: "Main", component: View });
      };
    `;

    sendFromHost({
      type: "host:init",
      pluginId: "sub",
      pluginName: "Sub",
      code: pluginCode,
      surface: { kind: "screen", id: "main" },
      theme: { scheme: "dark", narrow: false, tokens: DARK_THEME_TOKENS },
      epoch: 1,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    sendFromHost({ type: "host:event", name: "tick", payload: "updated-from-event" });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(root.querySelector("#val")?.textContent).toBe("updated-from-event");
    expect(received.some((m) => m.type === "guest:action" && m.action === "toast")).toBe(false);
  });
});
