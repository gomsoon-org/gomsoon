// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatSessionStateSchema, SidebarStateSchema, WorkspaceRecordSchema } from "@gomsoon/protocol";
import { App } from "./App";

const at = "2026-12-31T00:00:00.000Z";
const messages = [
  { id: "u1", role: "user", text: "Keep email sign-in.", timestamp: at },
  { id: "a1", role: "assistant", text: "Done.", timestamp: at },
];
const original = ChatSessionStateSchema.parse({
  sessionId: "s1", workspaceId: "w1", projectId: "w1", provider: "claude", title: "Login flow", cwd: "/repo",
  updatedAt: at, revision: 1, messages,
});
const forked = ChatSessionStateSchema.parse({
  ...original, sessionId: "s2", workspaceId: "w2", projectId: "w2", title: "Login flow · Fork", cwd: "/fork",
  forkedFrom: { sessionId: "s1", messageId: "a1", title: "Login flow", requestId: "00000000-0000-4000-8000-000000000001" },
});
const one = WorkspaceRecordSchema.parse({ id: "w1", name: "One", cwd: "/repo", createdAt: at, updatedAt: at });
const two = WorkspaceRecordSchema.parse({
  id: "w2", name: "login-retry", cwd: "/fork", createdAt: at, updatedAt: at,
  worktree: {
    commonDir: "/repo/.git", base: null, baseCommit: null,
    pendingSetup: { hash: "h1", commands: ["pnpm install"] },
  },
});

let root: Root;
let node: HTMLElement;
let created: boolean;
let createFork: () => Promise<unknown>;

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r)); });
const click = async (element: HTMLElement) => { await act(async () => element.click()); await settle(); };
const button = (text: string) =>
  [...node.querySelectorAll("button")].find((b) => b.textContent!.trim() === text)!;
const row = (title: string) => [...node.querySelectorAll<HTMLElement>(".sb-row")]
  .find((e) => e.querySelector(".sb-row-title")?.textContent === title);
const header = () => node.querySelector<HTMLElement>(".ws-title")!;
const startFork = async () => {
  await click([...node.querySelectorAll<HTMLElement>('[aria-label="More message actions"]')].at(-1)!);
  await click(button("Fork from here"));
  await click(button("Create fork"));
};

beforeEach(async () => {
  created = false;
  createFork = async () => ({ session: forked });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const quiet = class { observe() {} unobserve() {} disconnect() {} };
  vi.stubGlobal("ResizeObserver", quiet);
  vi.stubGlobal("IntersectionObserver", quiet);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Element.prototype.scrollIntoView = () => undefined;
  Element.prototype.scrollTo = () => undefined;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const sockets: { url: string; emit: (type: string, event: unknown) => void }[] = [];
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    listeners = new Map<string, ((event: unknown) => void)[]>();
    constructor(url: string | URL) {
      sockets.push({ url: String(url), emit: (type, event) => this.listeners.get(type)?.forEach((f) => f(event)) });
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
    }
    removeEventListener() {}
    close() {}
    send() {}
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const path = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
    let body: unknown = null;
    if (path === "/api/chat/sessions/s1/fork-preview") {
      body = { kind: "git", commit: "8".repeat(40), fallback: false };
    } else if (path === "/api/chat/sessions/s1/fork") {
      body = await createFork();
      created = true;
    } else if (path === "/api/workspaces") body = { workspaces: created ? [one, two] : [one] };
    else if (path.startsWith("/api/sessions/imported")) body = { sessions: [] };
    else if (path.startsWith("/api/chat/sessions?")) body = { sessions: created ? [original, forked] : [original] };
    else if (path === "/api/chat/sessions/s1") body = { session: original };
    else if (path === "/api/chat/sessions/s2") body = { session: forked };
    else if (path === "/api/terminals") body = { terminals: [] };
    return new Response(JSON.stringify(body ?? { error: "not_found" }), {
      status: body ? 200 : 404, headers: { "content-type": "application/json" },
    });
  });
  node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
  await act(async () => root.render(<App />));
  const app = sockets.filter((s) => !s.url.includes("only=sidebar")).at(-1)!;
  await act(async () => app.emit("message", { data: JSON.stringify({
    type: "hello", daemonBootId: "boot", protocolVersion: 1, sidebarState: SidebarStateSchema.parse({}),
    catalog: { projects: [], workspaces: [] }, workspaces: [one], importedSessions: [],
    chatSessions: [original], terminals: [], pairedDevices: [],
  }) }));
  await settle();
  await click(row("Login flow")!.querySelector<HTMLElement>(".sb-row-main")!);
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("opens the fork in its new workspace, and leads back to the original", async () => {
  expect(header().textContent).toBe("Login flow");
  await startFork();

  expect(header().textContent).toContain("Login flow · Fork");
  expect(header().querySelector(".gm-fork-icon")).not.toBeNull();
  const listed = row("Login flow · Fork")!;
  expect(listed.querySelector(".gm-fork-icon")).not.toBeNull();
  expect(listed.textContent).toContain("forked chat");
  expect(row("Login flow")!.querySelector(".gm-fork-icon")).toBeNull();
  expect(node.querySelector(".gm-setup-card")!.textContent).toContain("pnpm install");

  await click(node.querySelector<HTMLElement>(".ws-fork-rule button")!);
  expect(header().textContent).toBe("Login flow");
});

it("stays on the chat the user moved to while the fork was made", async () => {
  let finish!: (value: unknown) => void;
  createFork = () => new Promise((resolve) => { finish = resolve; });
  await startFork();
  await click(button("Schedules"));
  await act(async () => finish({ session: forked }));
  await settle();

  expect(node.querySelector(".ws-title")).toBeNull();
  expect(row("Login flow · Fork")).not.toBeUndefined();
});
