// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatSessionStateSchema, ImportedSessionRecordSchema, SidebarStateSchema } from "@gomsoon/protocol";
import { App } from "./App";

const at = "2026-12-29T00:00:00.000Z";
const record = (id: string, archivedAt: string | null) => ImportedSessionRecordSchema.parse({
  id, workspaceId: "w1", provider: "claude", nativeId: id, cwd: "/repo", title: `Title ${id}`,
  firstPromptPreview: null, lastPromptPreview: null, updatedAt: at, importedAt: at, archivedAt,
  messageCount: 1, transcriptTruncated: false,
});
/** Opened before, so the daemon lists it, but only its imported record says that it is archived. */
const opened = ChatSessionStateSchema.parse({
  sessionId: "opened", workspaceId: "w1", provider: "claude", title: "Title opened", cwd: "/repo",
  updatedAt: at, importedAt: at, messages: [],
});
const workspaces = [{ id: "w1", name: "One", cwd: "/repo", createdAt: at, updatedAt: at }];

let reads: number[];
let root: Root;
let node: HTMLElement;
let send: (message: object) => Promise<void>;
let answers: { all: (() => Promise<unknown>); open: () => unknown };

const hello = () => send({
  type: "hello", daemonBootId: "boot", protocolVersion: 1, sidebarState: SidebarStateSchema.parse({}),
  catalog: { projects: [], workspaces: [] }, workspaces, archivedLeftOut: true,
  importedSessions: [record("open", null)], chatSessions: [opened], terminals: [], pairedDevices: [],
});
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r)); });
const button = (text: string) => [...node.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
const click = async (element: HTMLElement) => { await act(async () => element.click()); await settle(); };
const rows = () => [...node.querySelectorAll(".sb-row")].map((e) => e.textContent ?? "");
const archive = () => node.querySelector(".sb-archive")?.textContent ?? "";
const row = (title: string) =>
  [...node.querySelectorAll<HTMLElement>(".sb-row")].find((e) => e.textContent?.includes(title));
const showArchived = () => send({
  type: "sidebar_state_updated",
  sidebarState: SidebarStateSchema.parse({ version: 5, visibility: { showArchived: true } }),
});
const search = async () => {
  await click(node.querySelector<HTMLElement>(".us-open")!);
  return [...node.querySelectorAll<HTMLElement>("[role=option]")];
};
const toggleArchive = () => click(node.querySelector<HTMLElement>(".sb-archive-link button")!);

beforeEach(async () => {
  reads = [];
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
  send = async (message) => {
    const app = sockets.filter((s) => !s.url.includes("only=sidebar")).at(-1)!;
    await act(async () => app.emit("message", { data: JSON.stringify(message) }));
    await settle();
  };
  answers = {
    all: async () => [record("open", null), record("opened", at), record("old", at)],
    open: () => [record("open", null)],
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
    if (path === "/api/chat/sessions/open") {
      const json = JSON.stringify({ session: { ...opened, sessionId: "open", title: "Title open",
        messages: [{ id: "one", timestamp: at, role: "user", toolCalls: [], text: "x".repeat(1000000) }] } });
      reads.push(json.length);
      return new Response(json);
    }
    const body = path === "/api/sessions/imported?includeArchived=1" ? { sessions: await answers.all() }
      : path.startsWith("/api/sessions/imported") ? { sessions: answers.open() }
      : path.startsWith("/api/chat/sessions?") ? { sessions: [opened] }
      : path === "/api/chat/sessions/opened" ? { session: opened }
      : path === "/api/archived-workspaces" ? { workspaces: [] }
      : path === "/api/workspaces" ? { workspaces }
      : path === "/api/terminals" ? { terminals: [] }
      : init?.method === "POST" ? {}
      : null;
    return new Response(JSON.stringify(body ?? { error: "not_found" }), {
      status: body ? 200 : 404, headers: { "content-type": "application/json" },
    });
  });
  node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
  // Deliver hello before the HTTP fallback, independent of machine load.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => root.render(<App />));
    await act(async () => vi.advanceTimersByTimeAsync(0));
  } finally {
    vi.useRealTimers();
  }
  await hello();
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("reads the archived chats when the archive opens", async () => {
  expect(rows().join()).toContain("Title open");
  expect(rows().join()).not.toContain("Title opened");
  await toggleArchive();
  expect(archive()).toContain("Title opened");
  expect(archive()).toContain("Title old");
});

it("marks an archived chat in the search, and opens it read-only, before its record arrives", async () => {
  answers.all = () => new Promise(() => undefined);
  const found = await search();
  const result = found.find((e) => e.textContent!.includes("Title opened"))!;
  expect(result.textContent).toContain("Archived");
  expect(found.find((e) => !e.textContent!.includes("Title opened"))!.textContent).not.toContain("Archived");
  await click(result);
  expect(node.querySelector(".app-main")!.textContent).toContain("Title opened");
  expect(node.querySelector(".ws-textarea")).toBeNull();
  expect(row("Title opened")).toBeUndefined();
});

it("does not let an earlier archived list undo a newer list", async () => {
  let early!: (list: unknown) => void;
  answers.all = () => new Promise((resolve) => { early = resolve; });
  await showArchived();
  // "old" was restored meanwhile. Archiving another chat reads the list again.
  answers.open = () => [record("old", null)];
  answers.all = async () => [record("old", null), record("open", at), record("opened", at)];
  await click(row("Title open")!.querySelector<HTMLElement>(".sb-archive-btn")!);
  const restored = () => row("Title old")!.className;
  expect(restored()).not.toContain("sb-row-archived");
  early([record("open", null), record("old", at), record("opened", at)]);
  await settle();
  expect(restored()).not.toContain("sb-row-archived");
  expect(row("Title opened")!.className).toContain("sb-row-archived");
});

it("forgets the archived chats it knew when the daemon sends its list anew", async () => {
  const titles = async () => (await search()).map((e) => e.textContent).join();
  await toggleArchive();
  await toggleArchive();
  expect(await titles()).toContain("Title old");
  await act(async () => node.querySelector("dialog.gm-unified")!.dispatchEvent(new Event("cancel", { cancelable: true })));
  // Deleted from another window while this one was not connected.
  answers.all = () => new Promise(() => undefined);
  await hello();
  expect(await titles()).not.toContain("Title old");
});

it("offers to try again when the archived chats cannot be read", async () => {
  const good = answers.all;
  answers.all = async () => { throw new Error("offline"); };
  await toggleArchive();
  expect(archive()).toContain("Could not load archived tasks.");
  answers.all = good;
  await click(button("Retry"));
  expect(archive()).toContain("Title old");
});

it("reads the archived chats again when the archive opens after a failure", async () => {
  const good = answers.all;
  answers.all = async () => { throw new Error("offline"); };
  await showArchived();
  answers.all = good;
  await toggleArchive();
  expect(archive()).toContain("Title old");
});

it("reads the initial chat once after hello and again on reconnect", async () => {
  expect(reads).toHaveLength(1);
  expect(reads[0]).toBeGreaterThan(1000000);
  await hello();
  expect(reads).toHaveLength(2);
});

it("confirms only the chosen archived chat and keeps files and sibling chats", async () => {
  const original = fetch;
  answers.all = async () => [record("open", null), record("opened", at),
    { ...record("old", at), title: "Title opened", updatedAt: "2026-12-28T00:00:00.000Z" }];
  const attempts: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/api/archived-workspaces")) {
      return Response.json({ workspaces: [{ ...workspaces[0], archivedAt: at, sessionIds: ["opened", "old"] }] });
    }
    if (path.endsWith("/delete")) {
      if (init?.method !== "POST") return Response.json({ folder: null });
      attempts.push(path + " " + init.body);
      return attempts.length === 1 ? Response.json({ error: "busy" }, { status: 409 })
        : Response.json({ outcome: "kept" });
    }
    return original(input, init);
  });
  await toggleArchive();
  await click(node.querySelector<HTMLElement>(".sb-task summary")!);
  const findDeleteButton = () => node.querySelector<HTMLButtonElement>('details [aria-label="Delete Title opened (2/2)"]');
  expect(findDeleteButton()).toBeTruthy();
  await click(findDeleteButton()!);
  expect(document.querySelector("dialog[open]")?.textContent).toContain("Title opened (2/2)");
  await click(document.querySelector<HTMLButtonElement>("dialog[open] .gm-dialog-actions button")!);
  expect(attempts).toEqual([]);
  await click(findDeleteButton()!);
  const confirm = () => click(document.querySelector<HTMLButtonElement>(".gm-delete-submit")!);
  await confirm();
  expect(document.querySelector("dialog[open] [role=alert]")).toBeTruthy();
  expect(archive()).toContain("Title opened (2/2)");
  await confirm();
  expect(attempts).toEqual(Array(2).fill('/api/chat/sessions/old/delete {"trash":false}'));
  expect(archive()).not.toContain("Title opened (2/2)");
  expect(archive()).toContain("Title opened");
  expect(node.querySelector('.sb-task > [aria-label="Delete Title opened"]')).toBeTruthy();
});

it("opens an active subagent directly when its parent chat is archived so its confirmation card stays actionable on desktop and phone", async () => {
  const archivedParent = ChatSessionStateSchema.parse({
    sessionId: "archived-parent",
    workspaceId: "w1",
    provider: "claude",
    title: "Archived parent",
    cwd: "/repo",
    updatedAt: at,
    archivedAt: at,
    messages: [],
  });
  const activeChild = ChatSessionStateSchema.parse({
    sessionId: "active-child",
    workspaceId: "w1",
    parentSessionId: "archived-parent",
    provider: "claude",
    title: "Calendar Helper",
    cwd: "/repo",
    status: "waiting_permission",
    updatedAt: at,
    messages: [],
    pendingPermissions: [
      {
        id: "perm-child",
        sessionId: "active-child",
        turnId: "turn-1",
        toolName: "MCP google_helper",
        summary: "Fallback",
        confirmation: {
          message: "Google confirmation for main: create_event",
          question: "Allow this exact request once?",
        },
        status: "pending",
        createdAt: at,
      },
    ],
  });

  for (const mobile of [false, true]) {
    const responded: Array<{ path: string; body: unknown }> = [];
    const baseFetch = fetch;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: mobile && query.includes("max-width"),
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
      if (path === "/api/chat/sessions/active-child") return Response.json({ session: activeChild });
      if (path === "/api/chat/sessions/archived-parent") return Response.json({ session: archivedParent });
      if (path === "/api/chat/sessions/active-child/permissions/perm-child" && init?.method === "POST") {
        responded.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json({ ok: true });
      }
      return baseFetch(input, init);
    });

    // Re-mount App for the target viewport width so isMobileViewport matches.
    await act(async () => root.unmount());
    node.remove();
    node = document.body.appendChild(document.createElement("div"));
    root = createRoot(node);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => root.render(<App />));
      await act(async () => vi.advanceTimersByTimeAsync(0));
    } finally {
      vi.useRealTimers();
    }
    await send({
      type: "hello",
      daemonBootId: "boot",
      protocolVersion: 1,
      sidebarState: SidebarStateSchema.parse({}),
      catalog: { projects: [], workspaces: [] },
      workspaces,
      archivedLeftOut: true,
      importedSessions: [record("open", null)],
      chatSessions: [opened, archivedParent, activeChild],
      terminals: [],
      pairedDevices: [],
    });

    window.location.hash = "#chat=active-child";
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await settle();

    expect(node.textContent).toContain("Google confirmation for main: create_event");
    expect(node.textContent).toContain("Allow this exact request once?");
    expect(node.textContent).not.toContain("Archived · Archived parent");

    const allowBtn = [...node.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Allow once")!;
    expect(allowBtn).toBeTruthy();
    await click(allowBtn);
    expect(responded).toEqual([
      {
        path: "/api/chat/sessions/active-child/permissions/perm-child",
        body: { decision: "allow_once", confirmedForm: true },
      },
    ]);
  }
});

it("preserves a pending subagent request when restoring its parent across HTTP and WebSocket update orderings", async () => {
  const baseFetch = fetch;
  for (const wsBeforeRestoreResolve of [false, true]) {
    const parentRestored = ChatSessionStateSchema.parse({
      sessionId: "restore-parent",
      workspaceId: "w1",
      provider: "claude",
      title: "Restore parent",
      cwd: "/repo",
      updatedAt: at,
      messages: [],
    });
    const parentArchived = ChatSessionStateSchema.parse({
      ...parentRestored,
      archivedAt: at,
    });
    const childA = ChatSessionStateSchema.parse({
      sessionId: "restore-child-a",
      workspaceId: "w1",
      parentSessionId: "restore-parent",
      provider: "claude",
      title: "Child A",
      cwd: "/repo",
      updatedAt: at,
      messages: [{ id: "ca1", role: "assistant", text: "Output from Child A", timestamp: at, toolCalls: [], streaming: false }],
    });
    const childB = ChatSessionStateSchema.parse({
      sessionId: "restore-child-b",
      workspaceId: "w1",
      parentSessionId: "restore-parent",
      provider: "claude",
      title: "Child B",
      cwd: "/repo",
      status: "waiting_permission",
      updatedAt: at,
      messages: [{ id: "cb1", role: "assistant", text: "Output from Child B", timestamp: at, toolCalls: [], streaming: false }],
      pendingPermissions: [
        {
          id: "perm-restore-b",
          sessionId: "restore-child-b",
          turnId: "turn-1",
          toolName: "MCP google_helper",
          summary: "Fallback",
          confirmation: {
            message: "Confirm Child B action",
            question: "Allow Child B once?",
          },
          status: "pending",
          createdAt: at,
        },
      ],
    });

    let parentState = parentArchived;
    let resolveRestore!: () => void;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
      if (path.startsWith("/api/chat/sessions?")) {
        return Response.json({ sessions: [opened, parentState, childA, childB] });
      }
      if (path === "/api/chat/sessions/restore-parent") return Response.json({ session: parentState });
      if (path === "/api/chat/sessions/restore-child-a") return Response.json({ session: childA });
      if (path === "/api/chat/sessions/restore-child-b") return Response.json({ session: childB });
      if (path === "/api/archive/restore" && init?.method === "POST") {
        if (wsBeforeRestoreResolve) {
          await new Promise<void>((resolve) => { resolveRestore = resolve; });
        }
        parentState = parentRestored;
        return Response.json({ ok: true });
      }
      return baseFetch(input, init);
    });

    const archivedChildB = { ...childB, archivedAt: at };
    await send({
      type: "hello",
      daemonBootId: "boot",
      protocolVersion: 1,
      sidebarState: SidebarStateSchema.parse({}),
      catalog: { projects: [], workspaces: [] },
      workspaces,
      archivedLeftOut: true,
      importedSessions: [record("open", null)],
      chatSessions: [opened, parentArchived, childA, archivedChildB],
      terminals: [],
      pairedDevices: [],
    });

    window.location.hash = "#chat=restore-child-b";
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await settle();
    expect(node.textContent).toContain("Archived · Restore parent");

    const restoreBtn = button("Restore");
    expect(restoreBtn).toBeTruthy();
    if (wsBeforeRestoreResolve) {
      act(() => restoreBtn.click());
      await settle();
      // WS session update arrives before the restore HTTP request resolves.
      parentState = parentRestored;
      await send({ type: "chat_session_updated", session: parentRestored });
      await act(async () => { resolveRestore(); });
      await settle();
    } else {
      await click(restoreBtn);
      await send({ type: "chat_session_updated", session: parentRestored });
    }

    // Restoring restore-parent must preserve requestedSubagent and open Child B (not fall back to Child A or closed pane).
    expect(node.textContent).toContain("Confirm Child B action");
    expect(node.textContent).toContain("Allow Child B once?");
  }
});
