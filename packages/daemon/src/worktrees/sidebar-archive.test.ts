import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SidebarArchive } from "./sidebar-archive.js";

function setup(duringRoot: () => void = () => {}) {
  const rows = new Map<string, { sessionId: string; parentSessionId?: string; activeTurnId?: string; archivedAt?: string }>([
    ["root", { sessionId: "root" }],
    ["child", { sessionId: "child", parentSessionId: "root", activeTurnId: "t" }],
  ]);
  const restore = vi.fn(async (id: string) => { delete rows.get(id)!.archivedAt; });
  const scheduleRelease = vi.fn();
  const draining = new Map<string, string>();
  const waiting = new Set<string>();
  const stopWaiting = vi.fn(async (id: string) => { waiting.delete(id); });
  const service = new SidebarArchive(...([
    { listImportedSessions: () => [], getWorkspace: () => ({ id: "w", worktree: {} }), scheduleRelease },
    { checkArchiveTurn(id: string) {
        if (rows.get(id)?.archivedAt) throw new Error("Already archived");
      }, archiveTurnId: (id: string) => draining.get(id) ?? rows.get(id)?.activeTurnId ?? null,
      listSidebarSummaries: () => [...rows.values()], peekSession: (id: string) => rows.get(id),
      isArchived: (id: string) => !!rows.get(id)?.archivedAt, isBusy: (id: string) => draining.has(id) || !!rows.get(id)?.activeTurnId,
      unarchiveSession: restore },
    { isAwaiting: (id: string) => waiting.has(id), stopWaiting, archiveChat: async (id: string) => {
      rows.get(id)!.archivedAt = "now";
      if (id === "root") duringRoot();
    } },
    {}, {}, {}, () => {},
  ] as unknown as ConstructorParameters<typeof SidebarArchive>));
  async function archive() {
    const sessionId = "root";
    const { body } = await service.handle("/api/archive/tree-preview", { sessionId });
    const token = (body as { tree: { token: string } }).tree.token;
    return service.handle("/api/archive/tree", { sessionId, token });
  }
  return { rows, draining, waiting, stopWaiting, archive, restore, service, scheduleRelease };
}

it("accepts a task finishing during archive and schedules one release after the batch", async () => {
  const h = setup(() => { delete h.rows.get("child")!.activeTurnId; });
  try {
    expect((await h.archive()).status).toBe(200);
    expect(h.scheduleRelease).toHaveBeenCalledTimes(1);
  } finally { h.service.close(); }
});

it("rolls back if a new descendant appeared during archive without stopping it", async () => {
  const h = setup(() => h.rows.set("new", { sessionId: "new", parentSessionId: "child" }));
  try {
    expect((await h.archive()).status).toBe(409);
    for (const row of h.rows.values()) expect(row.archivedAt).toBeFalsy();
  } finally { h.service.close(); }
});

it("continues undo after a failed restore and allows retry", async () => {
  const h = setup();
  try {
    const token = ((await h.archive()).body as { undo: string }).undo;
    h.restore.mockRejectedValueOnce(new Error("busy"));
    expect((await h.service.handle("/api/archive/tree-undo", { token })).status).toBe(409);
    expect(h.rows.get("child")!.archivedAt).toBeFalsy();
    expect((await h.service.handle("/api/archive/tree-undo", { token })).status).toBe(200);
    expect(h.rows.get("root")!.archivedAt).toBeFalsy();
  } finally { h.service.close(); }
});

it("rejects an idle tree archive if a child starts running after preview", async () => {
  const h = setup();
  delete h.rows.get("child")!.activeTurnId;
  try {
    const { body } = await h.service.handle("/api/archive/tree-preview", { sessionId: "root" });
    const tree = (body as { tree: { chats: number; running: number; token: string } }).tree;
    expect(tree.running).toBe(0);
    h.rows.get("child")!.activeTurnId = "late-turn";
    const result = await h.service.handle("/api/archive/tree", { sessionId: "root", token: tree.token });
    expect(result.status).toBe(409);
    for (const row of h.rows.values()) expect(row.archivedAt).toBeFalsy();
  } finally { h.service.close(); }
});

it("accepts a confirmed task finishing while the dialog is open", async () => {
  const h = setup();
  try {
    const sessionId = "root";
    const { body } = await h.service.handle("/api/archive/tree-preview", { sessionId });
    const token = (body as { tree: { token: string } }).tree.token;
    delete h.rows.get("child")!.activeTurnId;
    expect((await h.service.handle("/api/archive/tree", { sessionId, token })).status).toBe(200);
  } finally { h.service.close(); }
});

it("leaves replacement turns alone and reports both the conflict and rollback failure", async () => {
  const h = setup(() => { h.rows.get("child")!.activeTurnId = "replacement"; });
  h.restore.mockRejectedValueOnce(new Error("busy"));
  try {
    const result = await h.archive();
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ message: expect.stringMatching(/changed.*busy/) });
    expect(h.rows.get("child")!.archivedAt).toBeFalsy();
  } finally { h.service.close(); }
});

it.each(["preview", "archive"])("allows a confirmed agent to finish and keep waiting during %s", async phase => {
  const finish = () => {
    delete h.rows.get("child")!.activeTurnId;
    h.waiting.add("child");
  };
  const h = setup(() => { if (phase === "archive") finish(); });
  try {
    const sessionId = "root";
    const { body } = await h.service.handle("/api/archive/tree-preview", { sessionId });
    const token = (body as { tree: { token: string } }).tree.token;
    if (phase === "preview") finish();
    expect((await h.service.handle("/api/archive/tree", { sessionId, token })).status).toBe(200);
    expect(h.stopWaiting).toHaveBeenCalledWith("child");
  } finally { h.service.close(); }
});

it("never rolls back an independent archive during stopWaiting", async () => {
  const h = setup();
  h.waiting.add("child");
  h.stopWaiting.mockImplementationOnce(async id => { h.rows.get(id)!.archivedAt = "elsewhere"; });
  try {
    expect((await h.archive()).status).toBe(409);
    expect(h.rows.get("child")!.archivedAt).toBe("elsewhere");
    expect(h.rows.get("root")!.archivedAt).toBeFalsy();
  } finally { h.service.close(); }
});

it("recognizes the same turn while it drains its last writes", async () => {
  const h = setup(() => {
    delete h.rows.get("child")!.activeTurnId;
    h.draining.set("child", "t");
  });
  try {
    expect((await h.archive()).status).toBe(200);
  } finally { h.service.close(); }
});

function folders(paths: Record<string, string>) {
  const rows = new Map(Object.entries(paths).map(([id, cwd]) =>
    [id, { sessionId: id, workspaceId: cwd, cwd, archivedAt: undefined as string | undefined }]));
  const records = new Map(Object.values(paths).map(cwd =>
    [cwd, { id: cwd, cwd, worktree: {}, releaseAfter: undefined as { chatId: string; at: number } | undefined }]));
  const cleanups: { folder: string; finish: () => void }[] = [];
  const log: string[] = [];
  const holdsIgnored = vi.fn(async () => false);
  const service = new SidebarArchive(...([
    {
      listImportedSessions: () => [],
      getWorkspace: (id: string) => records.get(id),
      allWorkspaces: () => [...records.values()],
      scheduleRelease: async (id: string, at: undefined) => { records.get(id)!.releaseAfter = at; },
    },
    {
      listSidebarSummaries: () => [...rows.values()],
      peekSession: (id: string) => rows.get(id),
      isArchived: (id: string) => !!rows.get(id)?.archivedAt,
      isBusy: () => false,
      unarchiveSession: async (id: string) => { log.push(`restore ${id}`); rows.get(id)!.archivedAt = undefined; },
    },
    { isAwaiting: () => false, archiveChat: async (id: string) => { rows.get(id)!.archivedAt = "now"; } },
    {
      holdsIgnored,
      archive: (folder: string) => new Promise(resolve => cleanups.push({
        folder, finish: () => { log.push(`cleaned ${folder}`); resolve({ status: "blocked" }); },
      })),
    },
    {}, {}, () => {},
  ] as unknown as ConstructorParameters<typeof SidebarArchive>));
  const act = (action: string, sessionId: string) => service.handle(`/api/archive/${action}`, { sessionId });
  /** The cleanup that follows an archive, without its ten seconds. */
  const cleanUp = async (...ids: string[]) => {
    for (const id of ids) records.get(paths[id]!)!.releaseAfter = { chatId: id, at: Date.now() };
    service.resume();
    await vi.waitFor(() => expect(cleanups.length).toBeGreaterThan(0));
  };
  return { act, cleanUp, cleanups, holdsIgnored, log, records, rows, service };
}

const settled = async (work: Promise<unknown>) => {
  let done = false;
  void work.then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  return done;
};

it("archives a chat while another folder is being cleaned up", async () => {
  const h = folders({ a: "/w/a", b: "/w/b" });
  try {
    await h.act("chat", "a");
    await h.cleanUp("a");
    expect(await settled(h.act("tree-preview", "b"))).toBe(true);
    expect(await settled(h.act("chat", "b"))).toBe(true);
    expect(h.rows.get("b")!.archivedAt).toBe("now");
  } finally { h.service.close(); }
});

it.each([["the same folder", "/w/a"], ["a folder inside it", "/w/a/nested"]])(
  "waits for the cleanup of %s", async (_name, cwd) => {
    const h = folders({ a: "/w/a", b: cwd });
    try {
      await h.act("chat", "a");
      await h.cleanUp("a");
      const archive = h.act("chat", "b");
      const undo = h.act("restore", "a");
      expect(await settled(archive)).toBe(false);
      expect(await settled(undo)).toBe(false);
      expect(h.rows.get("b")!.archivedAt).toBeUndefined();
      h.cleanups[0]!.finish();
      expect((await archive).status).toBe(200);
      expect((await undo).status).toBe(200);
      expect(h.log).toEqual(["cleaned /w/a", "restore a"]);
    } finally { h.service.close(); }
  });

it("cleans up one folder at a time", async () => {
  const h = folders({ a: "/w/a", b: "/w/b" });
  try {
    await h.act("chat", "a");
    await h.act("chat", "b");
    await h.cleanUp("a", "b");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(h.cleanups.map(c => c.folder)).toEqual(["/w/a"]);
    h.cleanups[0]!.finish();
    await vi.waitFor(() => expect(h.cleanups.map(c => c.folder)).toEqual(["/w/a", "/w/b"]));
  } finally { h.service.close(); }
});

it("keeps a folder with ignored files without examining it", async () => {
  const h = folders({ a: "/w/a" });
  h.holdsIgnored.mockResolvedValue(true);
  try {
    await h.act("chat", "a");
    h.records.get("/w/a")!.releaseAfter = { chatId: "a", at: Date.now() };
    h.service.resume();
    await vi.waitFor(() => expect(h.records.get("/w/a")!.releaseAfter).toBeUndefined());
    expect(h.holdsIgnored).toHaveBeenCalled();
    expect(h.cleanups).toEqual([]);
  } finally { h.service.close(); }
});

it("keeps the order of actions on a chat that moves while it waits", async () => {
  const h = folders({ a: "/w/a", x: "/w/a", b: "/w/b" });
  try {
    await h.act("chat", "a");
    await h.cleanUp("a");
    const archive = h.act("chat", "x");
    expect(await settled(archive)).toBe(false);
    Object.assign(h.rows.get("x")!, { cwd: "/w/b", workspaceId: "/w/b" });
    const restore = h.act("restore", "x");
    await settled(restore);
    h.cleanups[0]!.finish();
    expect((await archive).status).toBe(200);
    expect((await restore).status).toBe(200);
    expect(h.log).toEqual(["cleaned /w/a", "restore x"]);
    expect(h.rows.get("x")!.archivedAt).toBeUndefined();
  } finally { h.service.close(); }
});

it("asks about the children again when an Undo is still bringing them back", async () => {
  const h = setup();
  try {
    const token = ((await h.archive()).body as { undo: string }).undo;
    let finish!: () => void;
    const childIsBack = new Promise<void>(resolve => { finish = resolve; });
    h.restore.mockImplementation(async id => {
      if (id === "child") await childIsBack;
      delete h.rows.get(id)!.archivedAt;
    });
    const undo = h.service.handle("/api/archive/tree-undo", { token });
    await vi.waitFor(() => expect(h.rows.get("root")!.archivedAt).toBeUndefined());
    const preview = h.service.handle("/api/archive/tree-preview", { sessionId: "root" });
    finish();
    expect((await undo).status).toBe(200);
    expect((await preview).body).toMatchObject({ tree: { chats: 2 } });
  } finally { h.service.close(); }
});

it("stops the running parent first and then its children together", async () => {
  const rows = new Map(["root", "a", "b", "c"].map(id => [id, {
    sessionId: id, parentSessionId: id === "root" ? undefined : "root", archivedAt: undefined as string | undefined,
  }]));
  const stops = new Map<string, () => void>();
  const service = new SidebarArchive(...([
    { listImportedSessions: () => [], getWorkspace: () => undefined },
    {
      checkArchiveTurn: () => {},
      archiveTurnId: (id: string) => rows.get(id)!.archivedAt ? null : `turn of ${id}`,
      isBusy: (id: string) => !rows.get(id)!.archivedAt,
      listSidebarSummaries: () => [...rows.values()], peekSession: (id: string) => rows.get(id),
      isArchived: (id: string) => !!rows.get(id)?.archivedAt,
    },
    { isAwaiting: () => false, archiveChat: (id: string) => new Promise<void>(resolve => {
      stops.set(id, () => { rows.get(id)!.archivedAt = "now"; resolve(); });
    }) },
    {}, {}, {}, () => {},
  ] as unknown as ConstructorParameters<typeof SidebarArchive>));
  try {
    const { body } = await service.handle("/api/archive/tree-preview", { sessionId: "root" });
    const { tree } = body as { tree: { running: number; token: string } };
    expect(tree.running).toBe(4);
    const archive = service.handle("/api/archive/tree", { sessionId: "root", token: tree.token });
    await vi.waitFor(() => expect([...stops.keys()]).toEqual(["root"]));
    stops.get("root")!();
    await vi.waitFor(() => expect([...stops.keys()]).toEqual(["root", "a", "b", "c"]));
    for (const id of ["a", "b", "c"]) stops.get(id)!();
    expect((await archive).status).toBe(200);
  } finally { service.close(); }
});

it("rolls back a single archive if saving the release schedule fails", async () => {
  const h = setup();
  h.scheduleRelease.mockRejectedValueOnce(new Error("Disk full"));
  try {
    const result = await h.service.handle("/api/archive/chat", { sessionId: "root" });
    expect(result).toMatchObject({ status: 409, body: { message: "Disk full" } });
    expect(h.rows.get("root")!.archivedAt).toBeFalsy();
  } finally { h.service.close(); }
});

it("auto-archives managed worktrees whose folder is gone and that have no active chats or terminals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gomsoon-prune-"));
  const existing = join(dir, "existing");
  const missingEmpty = join(dir, "missing-empty");
  const missingActiveChat = join(dir, "missing-active-chat");
  const missingImported = join(dir, "missing-imported");
  const missingTerminal = join(dir, "missing-terminal");
  const missingPlainProject = join(dir, "missing-plain");
  const missingRemoving = join(dir, "missing-removing");
  const commonDir = join(dir, "repo", ".git");
  try {
    // Only `existing` exists on disk.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(existing, { recursive: true });

    const workspaces = new Map<string, {
      id: string; name: string; cwd: string; archivedAt?: string;
      worktree?: { commonDir: string; base: string; baseCommit: string };
    }>([
      ["wt-existing", { id: "wt-existing", name: "existing", cwd: existing, worktree: { commonDir, base: "origin/main", baseCommit: "abc" } }],
      ["wt-empty", { id: "wt-empty", name: "empty", cwd: missingEmpty, worktree: { commonDir, base: "origin/main", baseCommit: "abc" } }],
      ["wt-chat", { id: "wt-chat", name: "chat", cwd: missingActiveChat, worktree: { commonDir, base: "origin/main", baseCommit: "abc" } }],
      ["wt-imported", { id: "wt-imported", name: "imported", cwd: missingImported, worktree: { commonDir, base: "origin/main", baseCommit: "abc" } }],
      ["wt-term", { id: "wt-term", name: "term", cwd: missingTerminal, worktree: { commonDir, base: "origin/main", baseCommit: "abc" } }],
      ["plain", { id: "plain", name: "plain", cwd: missingPlainProject }],
      ["wt-removing", { id: "wt-removing", name: "removing", cwd: missingRemoving, worktree: { commonDir, base: "origin/main", baseCommit: "abc" } }],
    ]);

    const archiveWorkspace = vi.fn(async (id: string) => {
      workspaces.get(id)!.archivedAt = "2027-01-02T00:00:00.000Z";
      return workspaces.get(id)!;
    });

    const service = new SidebarArchive(...([
      {
        listWorkspaces: () => [...workspaces.values()].filter(w => !w.archivedAt),
        allWorkspaces: () => [...workspaces.values()],
        getWorkspace: (id: string) => workspaces.get(id) ?? null,
        listImportedSessions: () => [{ id: "imp-1", workspaceId: "wt-imported", cwd: missingImported, archivedAt: null }],
        archiveWorkspace,
      },
      {
        listSessionSummaries: () => [{ sessionId: "chat-1", workspaceId: "wt-chat", cwd: missingActiveChat }],
        listSidebarSummaries: () => [{ sessionId: "chat-1", workspaceId: "wt-chat", cwd: missingActiveChat }],
        peekSession: () => undefined,
        isArchived: () => false,
        isBusy: () => false,
      },
      { isAwaiting: () => false },
      { checkProjectRemoval: vi.fn(async () => {}) },
      { list: () => [{ id: "term-1", workspaceId: "wt-term", status: "running" }] },
      { has: (cwd: string) => cwd === missingRemoving },
      () => {},
    ] as unknown as ConstructorParameters<typeof SidebarArchive>));

    try {
      await service.pruneMissingWorktrees();
      expect(archiveWorkspace).toHaveBeenCalledTimes(1);
      expect(archiveWorkspace).toHaveBeenCalledWith("wt-empty");
    } finally {
      service.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("includes missing-folder managed worktrees of the same repository in project removal preview", async () => {
  const commonDir = "/repo/.git";
  const all = [
    { id: "main", name: "repo", cwd: "/repo", git: { repositoryId: commonDir, repository: "repo", branch: "main", linked: false, root: true } },
    { id: "gone", name: "old-wt", cwd: "/worktrees/old-wt", worktree: { commonDir, base: "origin/main", baseCommit: "abc" } },
  ];
  const service = new SidebarArchive(...([
    {
      listWorkspaces: () => all,
      listImportedSessions: () => [],
      getWorkspace: (id: string) => all.find(w => w.id === id) ?? null,
    },
    { listSessionSummaries: () => [], peekSession: () => undefined, isBusy: () => false },
    { isAwaiting: () => false },
    { checkProjectRemoval: vi.fn(async () => {}), canRelease: vi.fn(async () => false) },
    { list: () => [] },
    { has: () => false },
    () => {},
  ] as unknown as ConstructorParameters<typeof SidebarArchive>));
  try {
    const res = await service.handle("/api/archive/preview", { workspaceIds: ["main", "gone"] });
    expect(res.status).toBe(200);
  } finally {
    service.close();
  }
});
