import { expect, it } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";
import { TeamEventSchema } from "@gomsoon/protocol";
import { reduceTeam, shouldWarn } from "./state";
import { ChangeWarning, RunControls } from "./TeamChat";

it("warns once per relevant version", () => {
  expect(shouldWarn(null, "changed")).toBe(true);
  expect(shouldWarn("changed", "changed")).toBe(false);
  expect(shouldWarn("changed", null)).toBe(false);
});

it("says when earlier file records cannot be read, and asks before going on", () => {
  const warned = (unreadable?: true) =>
    render(
      <ChangeWarning
        warning={{ member: "sam", paths: [], version: "v", ...(unreadable ? { unreadable } : {}) }}
        cancel={() => {}}
        proceed={() => {}}
      />
    );
  expect(warned(true)).toContain("cannot be read");
  expect(warned(true)).toContain("read the project files again");
  expect(warned(true)).toContain("Continue and re-read");
  expect(warned()).toContain("These files changed since this chat used them");
  expect(warned()).not.toContain("cannot be read");
});

const event = (seq: number, type: string, body: object) =>
  TeamEventSchema.parse({ version: 1, share: "abc", seq, request: "request", type, body });
const run = (seq: number, member: string, state: string) =>
  event(seq, "state", {
    of: "run",
    tree: "main",
    chat: "topic",
    member,
    run: member,
    provider: "codex",
    state,
  });
const first = run(1, "sam", "running"),
  second = run(2, "kim", "running");
const limit = event(3, "limit", { run: "sam", state: "waiting" });
it("reconciles two authors across replay, gaps and out of order completion", () => {
  const done = run(4, "kim", "completed");
  const applied = event(5, "file", {
    of: "change",
    tree: "main",
    run: "kim",
    change: "kim",
    revision: 1,
    state: "applied",
    files: [],
  });
  const full = [first, second, limit, done, applied];
  expect(reduceTeam([first, done]).cursor).toBe(1);
  const view = reduceTeam([first, done, ...full]);
  expect(view).toEqual(reduceTeam(full));
  expect(view.runs.get("kim")).toMatchObject({ member: "kim", completion: 4, change: { state: "applied" } });
  expect(view.runs.get("sam")?.waiting).toBe(true);
});
it("only offers stop and limit controls to the connected author", () => {
  const view = reduceTeam([first, second, limit]);
  const controls = (id: string, member: string | null) =>
    render(<RunControls run={view.runs.get(id)!} member={member} act={() => {}} />);
  expect(controls("sam", "sam")).toContain("Retry");
  expect(controls("sam", "kim")).not.toContain("button");
  expect(controls("kim", "kim")).toContain("Stop");
  expect(controls("kim", null)).not.toContain("button");
});

import { vi, afterEach } from "vitest";
import { canReview, completeHistory, taskTitles } from "./state";
import { Changes, heldFiles } from "./Changes";
import { teamRequest, replay } from "./client";
afterEach(() => vi.unstubAllGlobals());

it("requires every sequence through the authenticated host cursor", () => {
  expect(completeHistory(reduceTeam([first]), 1, 2)).toBe(false);
  expect(completeHistory(reduceTeam([first, second]), 2, 2)).toBe(true);
  expect(completeHistory(reduceTeam([first, { ...second, share: "other" }]), 2, 2)).toBe(false);
});
it("identifies tasks by their request text and never another chat’s text", () => {
  const message = {
    of: "message",
    tree: "main",
    chat: "topic",
    run: "sam",
    role: "user",
    member: "sam",
    message: "m1",
    text: "Change the sidebar",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const view = reduceTeam([
    first,
    event(2, "chat", message),
    event(3, "chat", { ...message, chat: "elsewhere", message: "m2", text: "Other" }),
  ]);
  expect(taskTitles(view, "main", "topic").get("sam")).toBe("Change the sidebar");
});
it("keeps private approval details out of other members and closed permissions", () => {
  const wait = event(2, "permission", { run: "sam", permission: "p", state: "waiting" });
  const resolved = event(3, "permission", { run: "sam", permission: "p", state: "resolved" });
  const permission = { run: "sam", permission: "p", tool: "Write", detail: "Private question" };
  const controls = (member: string, done: boolean) =>
    render(
      <RunControls
        run={reduceTeam(done ? [first, wait, resolved] : [first, wait]).runs.get("sam")!}
        member={member}
        act={() => {}}
        permission={permission}
      />
    );
  expect(controls("sam", false)).toContain("Private question");
  expect(controls("kim", false)).not.toContain("Private question");
  expect(controls("sam", true)).not.toContain("Private question");
});
const held = {
  of: "change",
  state: "held",
  change: "sam",
  tree: "main",
  run: "sam",
  revision: 2,
  reason: "conflict",
} as const;
it("keeps held review scoped to author or owner, and ended review to owner alone", () => {
  const r = reduceTeam([first, event(2, "file", held)]).runs.get("sam")!;
  expect(canReview(r, "sam", false)).toBe(true);
  expect(canReview(r, "kim", false)).toBe(false);
  expect(canReview(r, "host", true)).toBe(true);
  const ended = { ...held, files: [{ path: "note.txt", change: "modified" as const }] };
  const panel = (owner: boolean) =>
    render(<Changes session={{ share: "abc", owner }} ended={ended} close={() => {}} />);
  expect(panel(false)).toBe("");
  expect(panel(true)).toContain("note.txt");
  expect(panel(true)).not.toContain("Retry application");
  expect(panel(true)).not.toContain("Discard entire set");
});
it("rejects a revision change in a private list and keeps request IDs on resend", async () => {
  const call = vi.fn(async ({ request, body, action }) => ({
    ok: true,
    value: {
      share: "abc",
      request,
      type: action === "held" ? "held" : "accepted",
      body:
        action === "held"
          ? { ...held, files: [], revision: body.cursor ? 3 : 2, next: body.cursor ? null : "after" }
          : { seq: 1, run: "run" },
    },
  }));
  vi.stubGlobal("gomsoonDesktop", { team: { call } });
  const session = { share: "abc", owner: false };
  await expect(heldFiles(session, held)).rejects.toThrow("stale");
  const body = { tree: "main", chat: "topic", provider: "codex", text: "Hi", mode: "ask" };
  await teamRequest(session, "send", body, "retry1");
  await teamRequest(session, "send", body, "retry1");
  expect(call.mock.calls.slice(-2).map(([m]) => m.request)).toEqual(["retry1", "retry1"]);
});
it("replays owner pages and asks for pending once without opening a second connection", async () => {
  const operations: string[] = [];
  vi.stubGlobal("gomsoonDesktop", {
    team: {
      call: async ({ op, message }: { op: string; message: any }) => {
        operations.push(op + ":" + message.body.of);
        const page =
          message.body.after === 0
            ? Array.from({ length: 500 }, (_, i) => ({ ...first, seq: i + 1 }))
            : [{ ...second, seq: 501 }];
        return {
          ok: true,
          value: [
            ...page,
            {
              share: "abc",
              request: message.request,
              type: "accepted",
              body: { seq: page.at(-1)!.seq, run: null },
            },
          ],
        };
      },
    },
  });
  const sizes: number[] = [];
  await replay(
    { share: "abc", owner: true },
    (page) => sizes.push(page.length),
    () => true
  );
  expect(sizes).toEqual([500, 1]);
  expect(operations).toEqual(["owner.request:events", "owner.request:events", "owner.send:pending"]);
});

import { createChatMemory } from "./state";
const room = { share: "one", owner: false };
const sampleDraft = { id: "unique", text: "Keep this unsent draft", mode: "ask", checked: "rev1" } as const;
it("remembers reviewed versions and unsent drafts after remount and reload, isolated by room and member", () => {
  const disk = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => disk.set(key, value),
    removeItem: (key: string) => disk.delete(key),
  });
  const app = createChatMemory();
  const opened = app.open(room, "sam");
  opened.edit("main", "chat", sampleDraft);
  opened.confirm("main", "chat", "rev1");
  const reopened = app.open(room, "sam");
  expect(reopened.draft("main", "chat")).toEqual(sampleDraft);
  expect(reopened.last("main", "chat")).toBe("rev1");
  const reload = createChatMemory();
  const session = reload.open(room, "sam");
  expect(session.draft("main", "chat")).toEqual({ id: "unique", text: "Keep this unsent draft", mode: "ask" });
  expect(session.draft("main", "chat")?.checked).toBeUndefined();
  expect(shouldWarn(session.last("main", "chat"), "rev1")).toBe(false);
  expect(shouldWarn(session.last("main", "chat"), "rev2")).toBe(true);
  expect(session.last("else", "chat")).toBeNull();
  expect(session.last("main", "else")).toBeNull();
  expect(session.draft("else", "chat")).toBeUndefined();
  expect(session.draft("main", "else")).toBeUndefined();
  expect(reload.open({ ...room, share: "two" }, "sam").last("main", "chat")).toBeNull();
  expect(reload.open({ ...room, share: "two" }, "sam").draft("main", "chat")).toBeUndefined();
  expect(reload.open(room, "kim").last("main", "chat")).toBeNull();
  expect(reload.open(room, "kim").draft("main", "chat")).toBeUndefined();
  // Switching member in-session preserves each member's own persisted draft.
  reload.open(room, "kim").edit("main", "chat", { id: "kim-1", text: "Kim draft", mode: "ask" });
  expect(reload.open(room, "sam").draft("main", "chat")).toEqual({
    id: "unique",
    text: "Keep this unsent draft",
    mode: "ask",
  });
  expect(reload.open(room, "kim").draft("main", "chat")).toEqual({
    id: "kim-1",
    text: "Kim draft",
    mode: "ask",
  });
  // Clearing text removes persisted draft; forgetting room clears all drafts for that room.
  const reload2 = createChatMemory();
  const s2 = reload2.open(room, "sam");
  s2.edit("main", "chat", { id: "next", text: "", mode: "ask" });
  expect(createChatMemory().open(room, "sam").draft("main", "chat")).toBeUndefined();
  s2.edit("main", "chat", sampleDraft);
  reload2.forget(room);
  expect(createChatMemory().open(room, "sam").draft("main", "chat")).toBeUndefined();
});
it("keeps checks in memory when storage fails and rejects stale draft writes after a membership change", () => {
  const unavailable = () => {
    throw new Error("storage blocked");
  };
  vi.stubGlobal("localStorage", { getItem: unavailable, setItem: unavailable });
  const app = createChatMemory();
  const old = app.open(room, "sam");
  expect(old.last("main", "chat")).toBeNull();
  old.confirm("main", "chat", "rev");
  expect(app.open(room, "sam").last("main", "chat")).toBe("rev");
  old.edit("main", "chat", sampleDraft);
  expect(app.open(room, "kim").draft("main", "chat")).toBeUndefined();
  old.edit("main", "chat", sampleDraft);
  expect(app.open(room, "sam").draft("main", "chat")).toBeUndefined();
  app.open(room, "sam").edit("main", null, sampleDraft);
  app.forget(room);
  expect(app.open(room, "sam").draft("main", null)).toBeUndefined();
});

import { TeamChat, TeamConversation } from "./TeamChat";
import { selectPersonal } from "./state";
it("leaves the active team room when opening or creating a private chat", () => {
  const leave = vi.fn(),
    navigate = vi.fn();
  selectPersonal(leave, navigate);
  expect(leave).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledWith("workspace");
});
it("shows current owner approval requests inside the chat header", () => {
  const html = render(
    <TeamChat
      session={{ share: "one", owner: true }}
      memory={createChatMemory()}
      connected
      close={() => {}}
      refresh={() => {}}
      manage={() => {}}
      pending
    />
  );
  expect(html).toContain("Team · Needs approval");
});
it("shows a shared Markdown path without opening it on the reader’s computer", () => {
  vi.stubGlobal("gomsoonDesktop", { localLinks: true });
  const view = reduceTeam([event(1, "chat", {
    of: "message", tree: "main", chat: "topic", member: "sam", createdAt: "2026-01-01T00:00:00Z",
    run: null, message: "m1", role: "assistant", text: "[folder](/tmp/docs)",
  })]);
  const html = render(
    <TeamConversation items={[...view.items.values()]} runs={[]} session={room} name={() => "Sam"} result={() => null} />
  );
  expect(html).toContain("/tmp/docs");
  expect(html).not.toContain("data-local-path");
});

it("keeps interleaved answers, tools and results with each request and renders assistant Markdown", () => {
  const place = { tree: "main", chat: "topic", member: "sam", createdAt: "2026-01-01T00:00:00Z" };
  const message = (seq: number, run: string | null, role: string, text: string) =>
    event(seq, "chat", { ...place, of: "message", run, message: "m" + seq, role, text });
  const view = reduceTeam([
    message(1, null, "user", "Earlier first"),
    message(2, null, "assistant", "Earlier next"),
    message(3, "one", "user", "Question A"),
    message(4, "two", "user", "Question B"),
    message(5, "two", "assistant", "**Answer B**"),
    event(6, "chat", {
      of: "tool",
      tree: "main",
      chat: "topic",
      run: "one",
      call: "read1",
      name: "Read",
      status: "done",
      detail: "a.txt",
    }),
    message(7, "one", "assistant", "**Answer A**"),
    event(8, "state", {
      of: "run",
      tree: "main",
      chat: "topic",
      run: "one",
      member: "sam",
      provider: "codex",
      state: "completed",
    }),
  ]);
  const html = render(
    <TeamConversation
      items={[...view.items.values()]}
      runs={[...view.runs.values()]}
      session={room}
      name={() => "Sam"}
      result={(r) => <span>{r.state}</span>}
    />
  );
  expect(html).toMatch(
    /Earlier first.*Earlier next.*Question A.*a.txt.*<strong>Answer A<\/strong>.*completed.*Question B.*<strong>Answer B<\/strong>/s
  );
});


it("preserves private limit details and cancellation while AI retry access is off", () => {
  const run = reduceTeam([first, second, limit]).runs.get("sam")!;
  const controls = (member: string) => render(
    <RunControls run={run} member={member} act={() => {}} canRetry={false}
      limit={{ run: "sam", provider: "codex", resumeAt: "2026-12-28T00:00:00Z" }} />
  );
  expect(controls("sam")).toContain("Retry after");
  expect(controls("sam")).toContain("Cancel wait");
  expect(controls("sam")).not.toContain(">Retry<");
  expect(controls("kim")).toBe("");
});
