// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Capacitor } from "@capacitor/core";
import { encodePairingUri } from "@gomsoon/protocol";

const kept = vi.hoisted(() => ({ shares: [] as unknown[] }));
const links = vi.hoisted(() => ({ open: (_uri: string): void => undefined }));
vi.mock("./pairing-deeplink", async (original) => ({
  ...await original<typeof import("./pairing-deeplink")>(),
  subscribePairingDeepLinks: (onOffer: (uri: string) => void) => { links.open = onOffer; return () => undefined; },
}));
vi.mock("@capacitor/core", async (original) => {
  const real = await original<typeof import("@capacitor/core")>();
  return {
    ...real,
    registerPlugin: (name: string) => name !== "ShareInbox" ? real.registerPlugin(name) : {
      list: async () => ({ shares: kept.shares }),
      clear: async () => { kept.shares = []; },
      remove: async () => undefined,
      addListener: async () => ({ remove: async () => undefined }),
    },
  };
});

let root: Root;
let node: HTMLElement;
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r)); });
const screen = () => node.querySelector(".share-screen");
const button = (name: string) => [...node.querySelectorAll("button")]
  .filter((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name).at(-1)!;
const click = async (name: string) => { await act(async () => button(name).click()); await settle(); };

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const quiet = class { observe() {} unobserve() {} disconnect() {} };
  vi.stubGlobal("ResizeObserver", quiet);
  vi.stubGlobal("IntersectionObserver", quiet);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
  vi.stubGlobal("WebSocket", class { addEventListener() {} removeEventListener() {} close() {} send() {} });
  Element.prototype.scrollIntoView = () => undefined;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
  vi.spyOn(Capacitor, "isPluginAvailable").mockImplementation((name) => name === "ShareInbox");
  // A cancelled share never comes back, so each test needs its own.
  kept.shares = [{ id: crypto.randomUUID(), text: "https://a.example", files: [], problems: [] }];
  const { App } = await import("./App");
  node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
  await act(async () => root.render(<App />));
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("steps aside for pairing, then still holds what was shared until it is cancelled", async () => {
  expect(screen()!.querySelector("textarea")!.value).toBe("https://a.example");
  await click("Pair with Mac");
  expect(screen()).toBeNull();
  const back = [...node.querySelectorAll("button")].find((b) => /back/i.test(b.getAttribute("aria-label") ?? b.textContent!))!;
  await act(async () => back.click());
  await settle();
  expect(screen()!.querySelector("textarea")!.value).toBe("https://a.example");
  await click("Cancel");
  expect(screen()).toBeNull();
  expect(kept.shares).toEqual([]);
});

it("makes room for a pairing link, whose error would be hidden behind it", async () => {
  expect(screen()).not.toBeNull();
  await act(async () => links.open(encodePairingUri({
    v: 1, relayUrl: "wss://relay.example/relay", routeId: `rt-${"a".repeat(52)}`, daemonPublicKey: btoa("k".repeat(32)),
    inviteToken: "invite-token", hostName: "Studio", expiresAt: new Date(Date.now() + 60_000).toISOString(),
  })));
  expect(node.textContent).toContain("Confirm encrypted pairing");
  expect(screen()).toBeNull();
  const dialog = [...node.querySelectorAll(".gm-modal-backdrop")].find((d) => d.textContent!.includes("Confirm encrypted pairing"))!;
  await act(async () => [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click());
  expect(screen()!.querySelector("textarea")!.value).toBe("https://a.example");
});
