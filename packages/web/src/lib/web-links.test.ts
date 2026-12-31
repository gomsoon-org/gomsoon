import { afterEach, expect, it, vi } from "vitest";
import { isWebAddress, linksInApp, setLinksInApp, toAddress } from "./web-links";

afterEach(() => { vi.unstubAllGlobals(); });

it("reads what is typed as a web address, and refuses the rest", () => {
  expect(toAddress(" example.com/a ")).toBe("https://example.com/a");
  expect(toAddress("http://example.com")).toBe("http://example.com/");
  expect(toAddress("HTTPS://Example.com/A?q=1#x")).toBe("https://example.com/A?q=1#x");
  expect(toAddress("localhost:5173/x")).toBe("http://localhost:5173/x");
  expect(toAddress("127.0.0.1:8080")).toBe("http://127.0.0.1:8080/");
  expect(toAddress("[::1]:3000")).toBe("http://[::1]:3000/");
  expect(toAddress("example.com:8443/x")).toBe("https://example.com:8443/x");
  for (const bad of ["", "  ", "two words", "word", "javascript:alert(1)", "file:///etc/hosts", "mailto:a@example.com", "data:text/html,x", "gomsoon://x", "about:blank"])
    expect(toAddress(bad), bad).toBeNull();
});

it("opens web links in the app until the user turns that off", () => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  });
  expect(linksInApp()).toBe(true);
  setLinksInApp(false);
  expect(linksInApp()).toBe(false);
  setLinksInApp(true);
  expect(linksInApp()).toBe(true);
  vi.stubGlobal("localStorage", { getItem: () => { throw new Error("disabled"); } });
  expect(linksInApp()).toBe(true);
});

it("takes only an address that names a host for a web address", () => {
  for (const good of ["https://example.com", "HTTP://localhost:3000/x"]) expect(isWebAddress(good), good).toBe(true);
  for (const bad of ["https://", "http://?x", "https://exa mple.com", "https://example.com:99999", "mailto:a@example.com", 7, null])
    expect(isWebAddress(bad), String(bad)).toBe(false);
});
