import { describe, expect, it, vi } from "vitest";
import type { ImportedSessionRecord, RemoteSessionCursor, RemoteSessionPage } from "@gomsoon/protocol";
import { mergeRecords, replaceOpen, SessionChanges, SessionListLoader } from "./session-list";

const record = (id: string, title = id) => ({ id, title }) as ImportedSessionRecord;
const page = (ids: string[], next: RemoteSessionCursor | null): RemoteSessionPage => ({
  chatSessions: [],
  importedSessions: ids.map((id) => record(id)),
  next,
});
const at = (imported: number) => ({ chats: 0, imported });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const first = [record("a"), record("b")];

function setup(fetchPage: (from: RemoteSessionCursor) => Promise<RemoteSessionPage>) {
  const pages: string[][] = [];
  const titles: string[][] = [];
  const lists: string[][] = [];
  const loader = new SessionListLoader(
    fetchPage,
    (got, list) => {
      pages.push(got.importedSessions.map((s) => s.id));
      titles.push(got.importedSessions.map((s) => s.title));
      if (list) lists.push(list.map((s) => s.title));
    },
    5,
  );
  return { loader, pages, titles, lists };
}

describe("the rest of a long session list", () => {
  it("is read page by page, and only when nothing more urgent is on its way", async () => {
    const fetchPage = vi.fn(async (from: RemoteSessionCursor) =>
      from.imported === 2 ? page(["c"], at(3)) : page(["d"], null),
    );
    const { loader, pages, lists } = setup(fetchPage);
    loader.start(first, at(2));
    await tick();
    expect(fetchPage).not.toHaveBeenCalled();
    loader.allow(true);
    await tick();
    expect(pages).toEqual([["c"], ["d"]]);
    expect(lists).toEqual([["a", "b", "c", "d"]]);
  });

  it("waits again while a chat loads", async () => {
    let answer!: (p: RemoteSessionPage) => void;
    const fetchPage = vi.fn(() => new Promise<RemoteSessionPage>((r) => (answer = r)));
    const { loader } = setup(fetchPage);
    loader.allow(true);
    loader.start(first, at(2));
    loader.allow(false);
    answer(page(["c"], at(3)));
    await tick();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    loader.allow(true);
    expect(fetchPage).toHaveBeenLastCalledWith(at(3));
  });

  it("keeps what changed while it was read", async () => {
    let answer!: (p: RemoteSessionPage) => void;
    const { loader, titles, lists } = setup(() => new Promise((r) => (answer = r)));
    loader.allow(true);
    loader.start(first, at(2));
    loader.changed([record("b", "renamed"), record("new")]);
    // The page was made before the change, and the new session moved the others by one.
    answer(page(["b", "c"], null));
    await tick();
    expect(titles[0]!.toSorted()).toEqual(["c", "new", "renamed"]);
    expect(lists[0]!.toSorted()).toEqual(["a", "c", "new", "renamed"]);
  });

  it("starts over when the daemon says so, and drops what was on its way", async () => {
    const answers: Array<(p: RemoteSessionPage) => void> = [];
    const fetchPage = vi.fn((_from: RemoteSessionCursor) => new Promise<RemoteSessionPage>((r) => answers.push(r)));
    const { loader, lists } = setup(fetchPage);
    loader.allow(true);
    loader.start(first, at(2));
    loader.restart();
    answers[0]!(page(["old"], null));
    await tick();
    expect(fetchPage).toHaveBeenLastCalledWith(at(0));
    answers[1]!(page(["new"], null));
    await tick();
    expect(lists).toEqual([["new"]]);
  });

  it("starts over when a session is archived, which moves the ones after it", async () => {
    const answers: Array<(p: RemoteSessionPage) => void> = [];
    const fetchPage = vi.fn((_from: RemoteSessionCursor) => new Promise<RemoteSessionPage>((r) => answers.push(r)));
    const { loader } = setup(fetchPage);
    loader.allow(true);
    loader.start(first, at(2));
    loader.changed([{ ...record("a"), archivedAt: null } as ImportedSessionRecord]);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    loader.changed([{ ...record("a"), archivedAt: "2026-12-25T01:00:00.000Z" } as ImportedSessionRecord]);
    expect(fetchPage).toHaveBeenLastCalledWith(at(0));
  });

  it("tries a page again after a failure, until the next hello", async () => {
    let fail = true;
    const fetchPage = vi.fn(async () => {
      if (fail) throw new Error("offline");
      return page(["c"], null);
    });
    const { loader, lists } = setup(fetchPage);
    loader.allow(true);
    loader.start(first, at(2));
    await tick();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    fail = false;
    await tick(20);
    expect(lists).toEqual([["a", "b", "c"]]);

    fail = true;
    loader.start(first, at(2));
    await tick();
    loader.start(first, null);
    const calls = fetchPage.mock.calls.length;
    await tick(20);
    expect(fetchPage).toHaveBeenCalledTimes(calls);
  });

  it("replaces known sessions and adds new ones", () => {
    const merged = mergeRecords(first, [record("b", "B"), record("c")]);
    expect(merged.map((s) => s.title)).toEqual(["a", "B", "c"]);
  });
});

describe("the list of this Mac", () => {
  const open = (id: string, title = id) => ({ ...record(id, title), archivedAt: null });
  const archived = (id: string) => ({ ...record(id), archivedAt: "2026-12-29T00:00:00.000Z" });

  it("replaces the open chats and keeps the archived ones that are known", () => {
    const known = [open("a", "old"), open("gone"), archived("b"), archived("restored")];
    expect(replaceOpen(known, [open("a", "new"), open("restored")])).toEqual([
      open("a", "new"), open("restored"), archived("b"),
    ]);
  });

  it("knows what changed after a question was asked", () => {
    const changes = new SessionChanges();
    changes.add([open("a", "before")]);
    const mark = changes.mark();
    expect(changes.since(mark)).toEqual([]);
    changes.add([open("b", "first")]);
    changes.add([archived("b"), open("c")]);
    expect(changes.since(mark)).toEqual([archived("b"), open("c")]);
  });

  it("refuses an answer from before the daemon sent its list anew", () => {
    const changes = new SessionChanges();
    const mark = changes.mark();
    changes.restart();
    expect(changes.since(mark)).toBeNull();
    expect(changes.since(changes.mark())).toEqual([]);
  });
});
