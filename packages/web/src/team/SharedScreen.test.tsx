// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamChat } from "./TeamChat";
import { createChatMemory } from "./state";

vi.mock("../usage/Usage", () => ({ useUsage: () => ({ used: true }), UsagePercent: () => null }));

const at = "2026-01-01T00:00:00Z";
const place = { tree: "main", chat: "topic" };
const message = (run: string | null, member: string | null, role: string, text: string, id = `${role[0]}-${run}`) =>
  ["chat", { of: "message", ...place, message: id, member, run, role, text, createdAt: at }] as const;
const run = (id: string, member: string, state: string, provider = "codex") =>
  ["state", { of: "run", ...place, run: id, member, provider, state }] as const;
const tool = (run: string | null, call: string, detail: string) =>
  ["chat", { of: "tool", ...place, run, call, name: "Read", status: "done", detail }] as const;
const start = [
  ["state", { of: "share", state: "active", name: "Demo" }],
  ["state", { of: "member", state: "joined", role: "member", member: "sam", name: "Sam Lee" }],
  ["state", { of: "member", state: "joined", role: "member", member: "kim", name: "Kim Park" }],
  ["state", { of: "tree", tree: "main", name: "main", revision: 1, state: "active" }],
  ["chat", { of: "chat", ...place, title: "Topic", archived: false, truncated: false }],
  ["chat", { of: "chat", tree: "main", chat: "other", title: "Other", archived: false, truncated: false }],
] as const;
const talk = [
  run("one", "kim", "completed"),
  message("one", "kim", "user", "Ship it now?"),
  message("one", "kim", "assistant", "Ship **it now** today."),
];
const catalogs = [{
  provider: "codex", enabled: true, available: true, binaryPath: null, discoveredAt: at, accessModes: ["ask", "plan"],
  models: [{ provider: "codex", id: "codex-1", label: "Codex model", isDefault: true, supportsReasoningEffort: false, reasoningLevels: [] }],
}];

let host: HTMLElement;
let root: Root;
let memory: ReturnType<typeof createChatMemory>;
let receive: (update: unknown) => void;
let seq: number;
let sends: { text: string; chat: string | null; request: string; checked?: string | null }[];
let server: { allowed: boolean; version: string | null; error: string; hold?: Promise<void> };
const noop = () => {};
const tell = (...bodies: (readonly [string, object])[]) =>
  bodies.forEach(([type, body]) => receive({ type: "message", share: "one", message: { version: 1, type, body, share: "one", request: "r", seq: ++seq } }));

beforeEach(() => {
  const disk = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => disk.set(k, v), removeItem: (k: string) => disk.delete(k),
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("A shared chat must not ask this computer."); }));
  Range.prototype.getBoundingClientRect = () => new DOMRect(10, 10, 50, 20);
  Element.prototype.scrollIntoView = noop;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event("close")); };
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  memory = createChatMemory();
  sends = [];
  server = { allowed: true, version: null, error: "" };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  getSelection()!.removeAllRanges();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function show(events: (readonly [string, object])[] = talk, chat: string | undefined = "topic") {
  seq = 0;
  const call = async ({ op, request, action, body }: any) => {
    if (op === "replay") {
      tell(...start, ...events);
      return { ok: true };
    }
    const answer = (type: string, data: object) => ({ ok: true, value: { version: 1, type, body: data, share: "one", request } });
    if (action === "aiAccess") return answer("aiAccess", { member: "sam", allowed: server.allowed, catalogs });
    if (action === "history") return answer("context", { member: "sam", paths: server.version ? ["a.txt"] : [], version: server.version, latest: seq });
    if (action !== "send") return answer("accepted", { seq, run: null });
    await server.hold;
    if (server.error) return answer("error", { code: server.error });
    sends.push({ ...body, request });
    return answer("accepted", { seq, run: "next" });
  };
  vi.stubGlobal("gomsoonDesktop", { localLinks: true, team: { call, onUpdate: (fn: typeof receive) => { receive = fn; return noop; } } });
  await act(async () => root.render(<TeamChat session={{ share: "one", owner: false }} memory={memory} connected
    {...(chat === undefined ? {} : { initial: { tree: "main", chat } })} close={noop} refresh={noop} manage={noop} pending={false} />));
  await act(async () => vi.advanceTimersByTimeAsync(50));
}
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name);
const click = (name: string) => act(async () => {
  expect(button(name), name).toBeDefined();
  button(name)!.click();
});
const send = () => act(async () => host.querySelector<HTMLButtonElement>(".ws-composer-wrap .ws-btn.primary")!.click());
const box = () => host.querySelector<HTMLTextAreaElement>(".ws-textarea");
const type = (el: HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
async function selectIn(id: string) {
  const text = host.querySelector(`[data-message-id="${id}"] strong:not(.ws-msg-author)`)!;
  await act(async () => {
    getSelection()!.selectAllChildren(text);
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(400);
  });
}
async function replyTo(text: string) {
  await selectIn("a-one");
  await click("Reply");
  await type(host.querySelector<HTMLTextAreaElement>(".passage-editor textarea")!, text);
  await click("Add to draft");
}
const choose = (chat: string) => act(async () => {
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Team chat"]')!;
  select.value = chat;
  select.dispatchEvent(new Event("change", { bubbles: true }));
});

it("replies to a passage, keeps it with its own chat and across a restart, and sends it once", async () => {
  await show();
  await replyTo("Not before Friday.");
  await type(box()!, "Thanks.");
  expect(sends).toEqual([]);

  await choose("other");
  expect(button("Remove reply")).toBeUndefined();
  expect(box()!.value).toBe("");

  act(() => root.unmount());
  root = createRoot(host);
  memory = createChatMemory();
  await show();
  expect(button("Remove reply")).toBeDefined();
  expect(box()!.value).toBe("Thanks.");

  await send();
  expect(sends).toHaveLength(1);
  expect(sends[0]!.chat).toBe("topic");
  expect(sends[0]!.text).toMatch(/it now[\s\S]*Not before Friday\.[\s\S]*Thanks\./);
  expect(button("Remove reply")).toBeUndefined();
  expect(box()!.value).toBe("");
  expect(createChatMemory().open({ share: "one", owner: false }, "sam").draft("main", "topic")).toBeUndefined();
});

it("keeps the replies through the changed files question and a failed send, under one request ID", async () => {
  server.version = "v1";
  await show();
  await replyTo("Not before Friday.");
  await send();
  expect(host.textContent).toContain("These files changed");
  expect(sends).toEqual([]);
  await click("Cancel");
  expect(button("Remove reply")).toBeDefined();

  server.error = "busy";
  await send();
  await click("Continue");
  expect(sends).toEqual([]);
  expect(button("Remove reply")).toBeDefined();
  // A reply alone is a draft too, also after a restart.
  const { id } = createChatMemory().open({ share: "one", owner: false }, "sam").draft("main", "topic")!;

  server.error = "";
  if (button("Continue")) await click("Continue");
  else await send();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ request: id, checked: "v1" });
  expect(button("Remove reply")).toBeUndefined();
});

it("sends once for two quick presses and keeps what was typed meanwhile", async () => {
  let release = noop;
  server.hold = new Promise((resolve) => { release = resolve; });
  await show();
  await replyTo("Not before Friday.");
  await type(box()!, "First");
  const primary = host.querySelector<HTMLButtonElement>(".ws-composer-wrap .ws-btn.primary")!;
  await act(async () => { primary.click(); primary.click(); });
  await choose("other");
  await choose("topic");
  await type(box()!, "Second");
  await replyTo("And tell Kim.");
  await act(async () => release());
  expect(sends).toHaveLength(1);
  expect(sends[0]!.text).toContain("First");
  expect(sends[0]!.text).not.toContain("And tell Kim.");
  expect(box()!.value).toBe("Second");
  expect(host.querySelectorAll('[aria-label="Remove reply"]')).toHaveLength(1);
  await send();
  expect(sends).toHaveLength(2);
  expect(sends[1]!.text).toMatch(/And tell Kim\.[\s\S]*Second/);
  expect(sends[1]!.text).not.toContain("Not before Friday.");
});

it("waits for the task of a new chat, then moves to that chat", async () => {
  await show([], "");
  let release = noop;
  server.hold = new Promise((resolve) => { release = resolve; });
  await type(box()!, "Start here");
  await send();
  await type(box()!, "Next");
  await act(async () => release());
  expect(sends).toMatchObject([{ chat: null, text: "Start here" }]);
  expect(box()!.readOnly).toBe(true);
  expect(host.querySelector<HTMLButtonElement>(".ws-composer-wrap .ws-btn.primary")!.disabled).toBe(true);
  await act(async () => tell(run("next", "sam", "running"), message("next", "sam", "user", "Start here")));
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Team chat"]')!.value).toBe("topic");
  expect(box()!.readOnly).toBe(false);
  expect(button("Stop")).toBeUndefined();
});

it("never reaches this computer for what other people wrote", async () => {
  await show([
    run("one", "kim", "completed"),
    message("one", "kim", "user", "Look at /tmp/secret.txt"),
    message("one", "kim", "assistant", "[folder](/tmp/docs) `/tmp/code.ts` ![shot](/tmp/shot.png) [page](/tmp/page.html) **[deep](/tmp/deep)**"),
    tool("one", "read1", "[out](/tmp/out.txt)"),
  ]);
  expect(host.textContent).toContain("/tmp/docs");
  expect(host.querySelector("[data-local-path], .ws-local-link, .reply-file, img")).toBeNull();
  expect(button("Attach files")).toBeUndefined();
  await type(box()!, "@a");
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(host.querySelector('[role="listbox"]')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps interleaved answers, tools and results with each request, and names their authors", async () => {
  await show([
    message(null, null, "user", "Earlier first", "m1"),
    message(null, null, "assistant", "Earlier next", "m2"),
    message("one", "sam", "user", "Question A"),
    message("two", "kim", "user", "Question B"),
    message("two", "kim", "assistant", "**Answer B**"),
    tool("one", "read1", "a.txt"),
    message("one", "sam", "assistant", "**Answer A**"),
    tool("one", "read2", "b.txt"),
    run("one", "sam", "completed"),
    run("two", "kim", "completed", "claude"),
  ]);
  // Two people used two providers side by side. Nobody switched, and the box shows its own next model.
  expect(host.textContent).not.toContain("Switched");
  expect(host.querySelector(".ws-composer-pills")!.textContent).toContain("Codex model");
  for (const el of host.querySelectorAll<HTMLButtonElement>('.ws-timeline button[aria-expanded="false"]'))
    await act(async () => el.click());
  const html = host.querySelector(".ws-timeline")!.innerHTML;
  expect(html).toMatch(
    /Earlier first.*Earlier next.*Question A.*Read.*<strong>Answer A<\/strong>.*Sam Lee · You · completed.*Question B.*<strong>Answer B<\/strong>.*Kim Park · completed/s
  );
  expect(html).toMatch(/a\.txt.*b\.txt/s);
  const head = (id: string) => host.querySelector(`[data-message-id="${id}"] .ws-msg-author`)!.textContent;
  expect([head("m1"), head("u-one"), head("a-one"), head("u-two"), head("a-two")]).toEqual([
    "Earlier chat", "Sam Lee · You", "Codex · Sam Lee · You", "Kim Park", "Claude Code · Kim Park",
  ]);
});

it("lets a member write while another member's task runs", async () => {
  await show([run("one", "kim", "running"), message("one", "kim", "user", "Long task")]);
  await type(box()!, "Mine");
  expect(host.querySelector(".ws-composer-wrap .ws-btn.primary")!.textContent).toMatch(/^Send/);
  await send();
  expect(sends).toMatchObject([{ text: "Mine" }]);
});

it("offers neither a message box nor a passage reply without AI access", async () => {
  server.allowed = false;
  await show();
  await act(async () => receive({ type: "message", share: "one", message: {
    version: 1, type: "typing", share: "one", request: "t", body: { ...place, member: "kim", active: true },
  } }));
  expect(host.textContent).toContain("Read only. Ask the project owner to allow AI tasks. Kim Park is typing…");
  expect(box()).toBeNull();
  await selectIn("a-one");
  expect(button("Reply")).toBeUndefined();
  expect(host.textContent).toContain("Ship it now today.");
});
