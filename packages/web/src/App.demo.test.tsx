// @vitest-environment jsdom
import { Capacitor } from "@capacitor/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";

const button = (label: string) =>
  [...document.querySelectorAll("button")].find(b => b.textContent === label);
const tap = async (label: string) => {
  expect(button(label), label).toBeDefined();
  await act(async () => button(label)!.click());
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each(["ios", "android"])("keeps the unpaired %s screen separate from sample data", async platform => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(Capacitor, "getPlatform").mockReturnValue(platform);
  vi.stubGlobal("Capacitor", { isNativePlatform: () => true });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  Element.prototype.scrollIntoView = () => undefined;
  Element.prototype.scrollTo = () => undefined;
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  try {
    await act(async () => root.render(<App />));
    expect(button("Pair with Mac")).toBeDefined();
    if (platform === "android") {
      expect(button("Try Demo")).toBeUndefined();
      return;
    }
    const originalFetch = globalThis.fetch;
    const originalSocket = globalThis.WebSocket;
    const fetch = vi.fn();
    const socket = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("WebSocket", socket);
    await tap("Try Demo");
    await tap("Attach sample image");
    expect(node.querySelector("svg[role=img]")).toBeTruthy();
    await tap("Send");
    await tap("Deny");
    await tap("Changes");
    expect(node.textContent).toContain("No changes");
    await tap("Chat");
    await tap("Send");
    await tap("Allow once");
    await tap("Changes");
    expect(node.textContent).toContain("+ Hello, Alpha!");
    await tap("Terminal");
    await tap("cat greeting.txt");
    expect(node.querySelector("pre")?.textContent).toContain("Hello, Alpha!");
    await tap("Reset");
    await tap("Changes");
    expect(node.textContent).toContain("No changes");
    expect(fetch).not.toHaveBeenCalled();
    expect(socket).not.toHaveBeenCalled();
    vi.stubGlobal("fetch", originalFetch);
    vi.stubGlobal("WebSocket", originalSocket);
    await tap("Exit demo");
    await tap("Pair with Mac");
    expect(node.textContent).toContain("Remote access");
  } finally {
    await act(async () => root.unmount());
    node.remove();
  }
});
