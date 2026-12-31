// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { linksInApp } from "../lib/web-links";
import { WebLinksRow } from "./WebLinksRow";

afterEach(() => { vi.unstubAllGlobals(); });

it("turns links in the app off and on again", async () => {
  const kept = new Map<string, string>();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
  vi.stubGlobal("gomsoonDesktop", { webTabs: {} });
  const el = document.createElement("div");
  const root = createRoot(el);
  await act(async () => root.render(<WebLinksRow className="row" />));
  const toggle = () => el.querySelector<HTMLElement>("[role=switch], input")!;
  await act(async () => toggle().click());
  expect(linksInApp()).toBe(false);
  await act(async () => toggle().click());
  expect(linksInApp()).toBe(true);
  act(() => root.unmount());
});

it("is off limits outside the Mac app", () => {
  const html = renderToStaticMarkup(<WebLinksRow className="row" />);
  expect(html).toContain("Available in the Mac app.");
  expect(html).toContain("disabled");
});
