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
