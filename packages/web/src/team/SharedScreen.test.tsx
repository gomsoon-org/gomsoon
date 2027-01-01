// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamChat } from "./TeamChat";
import type { TeamEvent } from "@gomsoon/protocol";
import { keepSame, teamTranscript } from "./session";
import { createChatMemory, reduceTeam } from "./state";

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
/** Every try, also one that fails. */
let tries: string[];
let server: { allowed: boolean; version: string | null; error: string; hold?: Promise<void>; holdCheck?: Promise<void> };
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
  tries = [];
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
    if (action === "history" && body.chat) await server.holdCheck;
    if (action === "history") return answer("context", { member: "sam", paths: server.version ? ["a.txt"] : [], version: server.version, latest: seq });
    if (action !== "send") return answer("accepted", { seq, run: null });
    tries.push(request);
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
  expect(tries).toHaveLength(1);
  const { id } = createChatMemory().open({ share: "one", owner: false }, "sam").draft("main", "topic")!;

  server.error = "";
  if (button("Continue")) await click("Continue");
  else await send();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ request: id, checked: "v1" });
  expect(tries).toEqual([id, id]);
  expect(button("Remove reply")).toBeUndefined();
});

const pause = () => {
  let release = noop;
  return { hold: new Promise<void>((resolve) => { release = resolve; }), release: () => act(async () => release()) };
};
const primary = () => host.querySelector<HTMLButtonElement>(".ws-composer-wrap .ws-btn.primary")!;

it.each(["holdCheck", "hold"] as const)("sends once and locks the draft until the answer (%s)", async (step) => {
  const { hold, release } = pause();
  server[step] = hold;
  await show();
  await replyTo("Not before Friday.");
  await type(box()!, "First");
  await act(async () => {
    const press = primary();
    press.click();
    if (step === "hold") press.click();
  });
  expect(box()!.readOnly).toBe(true);
  expect(primary().disabled).toBe(true);
  expect(button("Remove reply")!.hasAttribute("disabled")).toBe(true);
  // A shared chat has no way to call back a message that is on its way.
  expect(host.querySelector(".ws-btn.danger")).toBeNull();
  await type(box()!, "Second");
  expect(box()!.value).toBe("First");
  await release();
  expect(sends).toHaveLength(1);
  expect(sends[0]!.text).toMatch(/Not before Friday\.[\s\S]*First/);
  expect(box()!.value).toBe("");
  expect(box()!.readOnly).toBe(false);
  expect(button("Remove reply")).toBeUndefined();
});

it("keeps a reply that is still being written when the connection ends", async () => {
  await show();
  await selectIn("a-one");
  await click("Reply");
  await type(host.querySelector<HTMLTextAreaElement>(".passage-editor textarea")!, "Half a thought");
  await act(async () => receive({ type: "status", share: "one", state: "disconnected" }));
  expect(host.textContent).toContain("Disconnected");
  expect(memory.open({ share: "one", owner: false }, "sam").draft("main", "topic")!.replies).toMatchObject([
    { quote: "it now", text: "Half a thought" },
  ]);
  expect(sends).toEqual([]);
});

const connect = async (state: "disconnected" | "connected") => {
  await act(async () => receive({ type: "status", share: "one", state }));
  await act(async () => vi.advanceTimersByTimeAsync(50));
};
const openReply = async (text: string) => {
  await selectIn("a-one");
  await click("Reply");
  await type(host.querySelector<HTMLTextAreaElement>(".passage-editor textarea")!, text);
};
const saved = () => createChatMemory().open({ share: "one", owner: false }, "sam").draft("main", "topic");

it("leaves a newer draft alone when a late answer arrives after the chat was opened again", async () => {
  const { hold, release } = pause();
  server.hold = hold;
  await show();
  await type(box()!, "First");
  await send();
  act(() => root.unmount());
  root = createRoot(host);
  await show();
  await type(box()!, "Second");
  await release();
  expect(sends).toHaveLength(1);
  expect(saved()).toMatchObject({ text: "Second" });
});

it.each(["", "busy"])("keeps an open reply when the connection ends during a send (error %j)", async (error) => {
  const { hold, release } = pause();
  server.hold = hold;
  await show();
  await type(box()!, "First");
  await openReply("Half a thought");
  await send();
  const { id } = saved()!;
  await connect("disconnected");
  server.error = error;
  await release();
  expect(sends).toHaveLength(error ? 0 : 1);
  expect(saved()).toMatchObject({ text: error ? "First" : "", replies: [{ text: "Half a thought" }] });
  expect(saved()!.id).not.toBe(id);
});

it("does not send after Cancel, also while Continue checks the files again", async () => {
  server.version = "v1";
  await show();
  await type(box()!, "First");
  await send();
  const { hold, release } = pause();
  server.holdCheck = hold;
  await click("Continue");
  await click("Cancel");
  await release();
  expect(tries).toEqual([]);
  expect(box()!.value).toBe("First");
  expect(box()!.readOnly).toBe(false);
});

it("locks only the new chat that waits for its task, and does not pull the member back", async () => {
  await show([], "");
  await type(box()!, "Start here");
  await send();
  await choose("other");
  expect(box()!.readOnly).toBe(false);
  await type(box()!, "Elsewhere");
  await act(async () => tell(run("next", "sam", "running"), message("next", "sam", "user", "Start here")));
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Team chat"]')!.value).toBe("other");
  expect(box()!.value).toBe("Elsewhere");
});

it("keeps the chosen mode when a reply is saved without AI access", async () => {
  await show();
  await act(async () => host.querySelector<HTMLButtonElement>(".ws-pick-mode")!.click());
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Plan"))!.click());
  memory.open({ share: "one", owner: false }, "sam").edit("main", "topic", {
    ...saved()!, text: "First", provider: "claude", model: "claude-1", mode: "plan",
  });
  await openReply("Half a thought");
  server.allowed = false;
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await choose("other");
  expect(saved()).toMatchObject({
    text: "First", provider: "claude", model: "claude-1", mode: "plan", replies: [{ text: "Half a thought" }],
  });
});

it("waits for the task of a new chat, then moves to that chat", async () => {
  await show([], "");
  await type(box()!, "Start here");
  await send();
  expect(sends).toMatchObject([{ chat: null, text: "Start here" }]);
  expect(box()!.readOnly).toBe(true);
  expect(host.querySelector<HTMLButtonElement>(".ws-composer-wrap .ws-btn.primary")!.disabled).toBe(true);
  await type(box()!, "Next");
  expect(box()!.value).toBe("");
  await act(async () => tell(run("next", "sam", "running"), message("next", "sam", "user", "Start here")));
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Team chat"]')!.value).toBe("topic");
  expect(box()!.readOnly).toBe(false);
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
  expect(host.querySelector('[data-message-id="a-one"]')!.textContent).toMatch(/a\.txt.*b\.txt/s);
  expect(host.querySelector('[data-message-id="a-two"]')!.textContent).not.toMatch(/\.txt/);
  const head = (id: string) => host.querySelector(`[data-message-id="${id}"] .ws-msg-author`)!.textContent;
  expect([head("m1"), head("m2"), head("u-one"), head("a-one"), head("u-two"), head("a-two")]).toEqual([
    "Earlier chat", "Assistant · Earlier chat", "Sam Lee · You", "Codex · Sam Lee · You", "Kim Park", "Claude Code · Kim Park",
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

it("tells a task that waits for the account limit from a finished one", async () => {
  await show([
    run("one", "kim", "running"), message("one", "kim", "user", "Long task"), tool("one", "read1", "a.txt"),
    ["limit", { run: "one", state: "waiting" }],
  ]);
  const reply = host.querySelector('[data-message-id="a-one"]')!;
  expect(reply.textContent).toContain("Paused · waiting for quota");
  expect(reply.textContent).not.toContain("Completed");
  expect(host.textContent).toContain("Kim Park · Waiting for account limit");
});

it("shows a retry without a message, and no made-up time once it uses a tool", async () => {
  await show([...talk, run("again", "kim", "running")]);
  expect(host.textContent).toContain("Kim Park · running");
  await act(async () => tell(tool("again", "read9", "a.txt")));
  const row = host.querySelector('[data-message-id="a-again"]')!;
  expect(row.textContent).toContain("1 action");
  expect(row.textContent).not.toMatch(/\d+[hms]\b|[AP]M|NaN|Invalid/);
});

it("lists attachments and says when the start of the chat is missing", async () => {
  const [type, body] = message("one", "kim", "user", "See the photo");
  await show([
    ["chat", { of: "chat", ...place, title: "Topic", archived: false, truncated: true }],
    run("one", "kim", "completed"),
    [type, { ...body, attachments: [{ attachment: "f1", name: "photo.png", mimeType: "image/png", size: 10 }] }],
  ]);
  expect(host.textContent).toContain("photo.png");
  expect(host.textContent).toContain("Earlier messages are unavailable.");
});

it("keeps unchanged messages, and follows output above the last message", async () => {
  await show([
    run("one", "kim", "running"), message("one", "kim", "user", "A"), message("one", "kim", "assistant", "Part"),
    run("two", "sam", "running"), message("two", "sam", "user", "B"), message("two", "sam", "assistant", "Whole"),
  ]);
  const scroll = vi.fn();
  host.querySelector<HTMLElement>('[aria-label="Conversation timeline"]')!.scrollTo = scroll;
  await act(async () => tell(["chat", { of: "delta", ...place, message: "a-one", run: "one", text: " two" }]));
  expect(host.querySelector('[data-message-id="a-one"]')!.textContent).toContain("Part two");
  expect(scroll).toHaveBeenCalled();
});

it("reuses the messages that did not change", () => {
  const events = [...start, run("one", "kim", "running"), message("one", "kim", "user", "A"), tool("one", "r1", "a.txt"),
    message("one", "kim", "assistant", "Part"), ["chat", { of: "delta", ...place, message: "a-one", run: "one", text: " two" }] as const]
    .map(([type, body], i) => ({ version: 1, type, body, share: "one", request: "r", seq: i + 1 }) as unknown as TeamEvent);
  const at = (count: number) => teamTranscript(reduceTeam(events.slice(0, count)), "main", "topic").messages;
  const before = at(events.length - 1);
  const same = keepSame(before, at(events.length - 1));
  expect(same.map((m, i) => m === before[i])).toEqual([true, true]);
  const grown = keepSame(before, at(events.length));
  expect(grown.map((m, i) => m === before[i])).toEqual([true, false]);
  expect(grown[1]!.text).toBe("Part two");
});
