import { describe, expect, it } from "vitest";
import {
  CHAT_PROVIDER_IDS,
  canApprove,
  PermissionModeSchema,
  TeamEventSchema,
  TeamRequestSchema,
  TeamResponseSchema,
  TeamTypingSchema,
  transition,
  type Invite,
  type TeamRequest,
  type ProviderCatalogSnapshot,
} from "./index.js";

const DAY = 86_400_000;
const open: Invite = { issued: 0, state: "open" };
const pending: Invite = { issued: 0, state: "pending", claimant: "d" };

describe("invite transitions", () => {
  it("expires pending requests at exactly 24 hours", () => {
    const i = transition({ issued: 0, state: "open" }, "claim", "d", 0);
    expect(canApprove(i, "d", 86399999)).toBe(true);
    expect(canApprove(i, "d", 86400000)).toBe(false);
    expect(transition(i, "approve", "d", 86400000).state).toBe("closed");
    expect(() => transition(i, "claim", "e", 1)).toThrow();
  });

  it("counts the 24 hours from when the invite was issued, not claimed", () => {
    const issued = 1_000;
    const i = transition({ issued, state: "open" }, "claim", "d", issued + DAY - 1);
    expect(i).toEqual({ issued, state: "pending", claimant: "d" });
    expect(canApprove(i, "d", issued + DAY - 1)).toBe(true);
    expect(canApprove(i, "d", issued + DAY)).toBe(false);
  });

  it("closes an unclaimed invite that is claimed at 24 hours", () => {
    expect(transition(open, "claim", "d", DAY)).toEqual({ issued: 0, state: "closed" });
  });

  it("gives a repeated claim the same answer only for the same device", () => {
    expect(transition(pending, "claim", "d", 5)).toEqual(pending);
    expect(() => transition(pending, "claim", "e", 5)).toThrow();
  });

  it("refuses to approve or reject any device but the claimant", () => {
    for (const device of ["e", "", "D"]) {
      expect(canApprove(pending, device, 1)).toBe(false);
      expect(() => transition(pending, "approve", device, 1)).toThrow();
      expect(() => transition(pending, "reject", device, 1)).toThrow();
    }
  });

  it("refuses to approve or reject an invite nobody claimed", () => {
    expect(canApprove(open, "d", 1)).toBe(false);
    expect(() => transition(open, "approve", "d", 1)).toThrow();
    expect(() => transition(open, "reject", "d", 1)).toThrow();
    const inconsistent: Invite = { ...open, claimant: "d" };
    expect(canApprove(inconsistent, "d", 1)).toBe(false);
    expect(() => transition(inconsistent, "approve", "d", 1)).toThrow();
  });

  it("closes after approval, rejection and cancellation, and never reopens", () => {
    const closed: Invite = { issued: 0, state: "closed", claimant: "d" };
    expect(transition(pending, "approve", "d", 1)).toEqual(closed);
    expect(transition(pending, "reject", "d", 1)).toEqual(closed);
    expect(transition(pending, "cancel", "owner", 1)).toEqual(closed);
    expect(transition(open, "cancel", "owner", 1)).toEqual({ issued: 0, state: "closed" });
    expect(canApprove(closed, "d", 1)).toBe(false);
    for (const action of ["claim", "approve", "reject", "cancel"] as const) {
      expect(() => transition(closed, action, "d", 1)).toThrow();
    }
  });

  it("grants nothing on a claim without a device", () => {
    expect(() => transition(open, "claim", "", 1)).toThrow();
    expect(canApprove({ issued: 0, state: "pending" }, undefined as unknown as string, 1)).toBe(false);
  });

  it("grants nothing when the clock is unusable or behind the issue time", () => {
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(canApprove(pending, "d", now)).toBe(false);
      expect(() => transition(pending, "approve", "d", now)).toThrow();
      expect(() => transition(open, "claim", "d", now)).toThrow();
    }
    expect(canApprove({ ...pending, issued: Number.NaN }, "d", 1)).toBe(false);
  });

  it("leaves the stored invite untouched", () => {
    const stored = Object.freeze({ ...open });
    transition(stored, "claim", "d", 1);
    expect(stored).toEqual({ issued: 0, state: "open" });
  });
});

type Json = Record<string, unknown>;

const envelope = { version: 1, share: "share-1", request: "request-1" };
const secret = "s".repeat(43);
const place = { tree: "tree-1", chat: "chat-1" };
const send = {
  ...place, provider: "codex", text: "Fix the login test\n", mode: "ask", model: "model-1",
  reasoningEffort: "high", attachments: ["attachment-00000001"],
};
const at = "2026-01-02T03:04:05.000Z";

const model = {
  provider: "codex", id: "model-1.1", label: "Model 1.1", isDefault: true,
  supportsReasoningEffort: true, reasoningLevels: ["low", "high"], defaultReasoningLevel: "high",
};
const catalog = {
  provider: "codex", enabled: true, available: true, binaryPath: null,
  discoveredAt: at, models: [model], accessModes: ["plan", "edits"],
};

const requests: [action: string, body: Json][] = [
  ["share", { op: "preview", project: "project-1" }],
  ["share", { op: "start", project: "project-1", preview: "preview-1" }],
  ["invite", { op: "create" }],
  ["invite", { op: "cancel", invite: "invite-1" }],
  ["claim", { invite: "invite-1", secret, name: "Dana" }],
  ["approve", { op: "approve", invite: "invite-1", device: "device-1" }],
  ["approve", { op: "reject", invite: "invite-1", device: "device-1" }],
  ["revoke", { member: "member-1" }],
  ["leave", {}],
  ["end", {}],
  ["aiAccess", {}],
  ["aiAccess", { member: "member-1" }],
  ["aiAccess", { member: "member-1", allowed: true }],
  ["aiAccess", { member: "member-1", allowed: false }],
  ["login", { provider: "codex" }],
  ["logout", { provider: "antigravity" }],
  ["history", { of: "events", after: 0, limit: 200 }],
  ["history", { of: "chat", ...place, cursor: null, limit: 50 }],
  ["history", { of: "pending" }],
  ["history", { of: "chat", ...place, cursor: "cursor-1", limit: 50 }],
  ["send", send],
  ["send", { tree: "tree-1", chat: null, provider: "claude", text: "Start a new chat" }],
  ["typing", { ...place, active: true }],
  ["cancel", { run: "run-1" }],
  ["consent", { to: "permission", run: "run-1", permission: "permission-1", decision: "allow_once" }],
  ["consent", { to: "host_trust", provider: "codex", notice: 1 }],
  ["archive", place],
  ["archive", { ...place, confirmation: "confirmation-1" }],
  ["restore", place],
  ["download", { tree: "tree-1", path: "src/app.ts" }],
  ["attachment", { ...place, attachment: "a-1" }],
  ["createTree", { name: "Login fix", from: "tree-1" }],
  ["resolve", { tree: "tree-1", change: "change-1", revision: 3, resolution: "retry" }],
  ["resolve", { tree: "tree-1", change: "change-1", revision: 3, resolution: "discard" }],
  ["grantFile", { op: "grant", tree: "tree-1", path: "notes/plan.txt", policy: 2 }],
  ["grantFile", { op: "withdraw", tree: "tree-1", path: "notes/plan.txt", policy: 2 }],
  ["grantOrigin", { op: "grant", origin: "https://api.example.com", purpose: "Test data", policy: 2 }],
  ["grantOrigin", { op: "withdraw", origin: "https://api.example.com:8443", policy: 2 }],
  ["grantOrigin", { op: "dismiss", origin: "https://api.example.com", policy: 2 }],
  ["history", { of: "context", ...place, recover: true }],
  ["retry", { run: "run-1" }],
  ["files", { tree: "tree-1", cursor: null }],
  ["files", { tree: "tree-1", cursor: "src/app.ts" }],
  ["held", { tree: "tree-1", change: "change-1" }],
  ["held", { tree: "tree-1", change: "change-1", cursor: "src/app.ts" }],
  ["heldFile", { tree: "tree-1", change: "change-1", revision: 1, path: "src/app.ts" }],
];

const message = { message: "message-1", member: "member-1", run: null, role: "user", text: "Hi", createdAt: at };
const events: [type: string, body: Json][] = [
  ["state", { of: "share", state: "active", name: "Example" }],
  ["state", { of: "share", state: "ended" }],
  ["state", { of: "member", member: "member-1", name: "Dana", role: "member", state: "joined" }],
  ["state", { of: "tree", tree: "tree-1", name: "Login fix", revision: 4, state: "active" }],
  ["state", { of: "run", ...place, run: "run-1", member: "member-1", provider: "codex", state: "interrupted" }],
  ["chat", { of: "chat", ...place, title: "Login", archived: false, truncated: true }],
  ["chat", { of: "message", ...place, ...message }],
  ["chat", { of: "delta", ...place, message: "message-2", run: "run-1", text: "Do" }],
  ["chat", { of: "tool", ...place, run: "run-1", call: "call-1", name: "Read", status: "done", detail: null }],
  ["file", {
    of: "change", tree: "tree-1", change: "change-1", run: "run-1", state: "applied", revision: 4,
    files: [{ path: "src/app.ts", change: "modified" }],
  }],
  ["file", { of: "change", tree: "tree-1", change: "change-1", run: "run-1", state: "held", revision: 1, reason: "conflict" }],
  ["file", { of: "change", tree: "tree-1", change: "change-1", run: "run-1", state: "discarded", revision: 2 }],
  ["file", { of: "access", tree: "tree-1", path: "notes/plan.txt", shared: true }],
  ["permission", { run: "run-1", permission: "permission-1", state: "waiting" }],
  ["limit", { run: "run-1", state: "waiting" }],
  ["error", { code: "isolation_failed", run: "run-1" }],
];

const responses: [type: string, body: Json][] = [
  ["accepted", { seq: 7, run: "run-1" }],
  ["aiAccess", { member: "member-1", allowed: true, catalogs: [catalog] }],
  ["aiAccess", { member: "member-1", allowed: false, catalogs: [] }],
  ["error", { code: "stale" }],
  ["context", { member: "member-1", paths: [], version: "lost-1", unreadable: true }],
  ["preview", {
    preview: "preview-1", policy: 1, runs: 1, automations: 0, omitted: 0, unplaced: 0,
    trees: [{ tree: "tree-1", name: "Example", chats: 3, archived: 1 }],
    attachments: [{ ...place, attachment: "a-1", name: "plan.pdf", mimeType: "application/pdf", size: 12 }],
    notices: ["history", "command_output", "linux_only", "future_worktrees"],
    files: [{ tree: "tree-1", path: "src/app.ts", excluded: null }, { tree: "tree-1", path: ".env", excluded: "protected" }],
  }],
  ["invite", { invite: "invite-1", secret, expiresAt: at }],
  ["claim", { state: "pending", code: "042137" }],
  ["claim", { state: "approved", member: "member-1" }],
  ["claim", { state: "closed" }],
  ["claimant", { invite: "invite-1", device: "device-1", name: "Dana", code: "042137" }],
  ["login", { state: "consent_required", provider: "codex", notice: 1 }],
  ["login", { state: "pending", provider: "codex", verificationUrl: "https://example.com/device", userCode: "ABCD-1234" }],
  ["login", { state: "ready", provider: "codex" }],
  ["login", { state: "unavailable", provider: "codex" }],
  ["login", { state: "signed_out", provider: "codex" }],
  ["limit", { run: "run-1", provider: "codex", resumeAt: null }],
  ["permission", { run: "run-1", permission: "permission-1", tool: "shell", detail: "pnpm test" }],
  ["held", {
    tree: "tree-1", change: "change-1", revision: 1, reason: "conflict",
    files: [{ path: "src/app.ts", change: "deleted" }], next: null,
  }],
  ["held", {
    tree: "tree-1", change: "change-1", revision: 1, reason: "conflict", files: [], next: null, unlisted: true,
  }],
  ["heldFile", { transfer: "transfer-1", tree: "tree-1", change: "change-1", revision: 1, path: "src/app.ts", size: 12 }],
  ["origin", { origin: "https://api.example.com", run: "run-1", member: "member-1", policy: 2 }],
  ["history", {
    ...place, next: "cursor-1",
    items: [{ of: "message", ...place, ...message }],
  }],
  ["download", { transfer: "transfer-1", tree: "tree-1", path: "src/app.ts", size: 12, revision: 4 }],
  ["attachment", { transfer: "transfer-1", ...place, attachment: "a-1", size: 12 }],
  ["archive", { ...place, confirmation: "confirmation-1", runs: [{ run: "run-1", member: "member-1" }] }],
  ["files", { tree: "tree-1", files: ["src/app.ts"], next: "src/app.ts" }],
  ["files", { tree: "tree-1", files: [], next: null }],
  ["tree", { tree: "tree-2" }],
  ["transfer", { transfer: "transfer-1", state: "done" }],
  ["transfer", { transfer: "transfer-1", state: "failed", code: "stale" }],
];

const families = [
  { name: "request", schema: TeamRequestSchema, rows: requests.map(([action, body]) => ({ ...envelope, action, body })) },
  { name: "event", schema: TeamEventSchema, rows: events.map(([type, body]) => ({ ...envelope, seq: 1, type, body })) },
  { name: "response", schema: TeamResponseSchema, rows: responses.map(([type, body]) => ({ ...envelope, type, body })) },
  {
    name: "typing", schema: TeamTypingSchema,
    rows: [{ version: 1, share: "share-1", type: "typing", body: { ...place, member: "member-1", active: true } }],
  },
].flatMap(({ name, schema, rows }) =>
  rows.map((wire: Json) => ({
    label: `${name} ${wire.action ?? wire.type} ${JSON.stringify(wire.body)}`.slice(0, 100),
    schema,
    wire,
  })),
);

/** A copy of `wire` for each object in it, with one key added to that object. */
function withExtraKey(wire: Json, key: string, value: unknown): Json[] {
  const count = (node: unknown): number =>
    node && typeof node === "object"
      ? Object.values(node).reduce<number>((sum, child) => sum + count(child), Array.isArray(node) ? 0 : 1)
      : 0;
  return Array.from({ length: count(wire) }, (_, target) => {
    let index = 0;
    const visit = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(visit);
      if (!node || typeof node !== "object") return node;
      const mine = index++ === target;
      const copy = Object.fromEntries(Object.entries(node).map(([name, child]) => [name, visit(child)]));
      return mine ? { ...copy, [key]: value } : copy;
    };
    return visit(wire) as Json;
  });
}

const request = (action: string, body: Json) =>
  TeamRequestSchema.safeParse({ ...envelope, action, body }).success;
const event = (type: string, body: Json) =>
  TeamEventSchema.safeParse({ ...envelope, seq: 1, type, body }).success;
const response = (type: string, body: Json) =>
  TeamResponseSchema.safeParse({ ...envelope, type, body }).success;

describe("team messages", () => {
  it.each(families)("carries $label unchanged", ({ schema, wire }) => {
    expect(schema.parse(JSON.parse(JSON.stringify(wire)))).toEqual(wire);
  });

  it.each(families)("rejects unknown keys at every level of $label", ({ schema, wire }) => {
    const variants = withExtraKey(wire, "surprise", true);
    expect(variants.length).toBeGreaterThanOrEqual(2);
    for (const variant of variants) expect(schema.safeParse(variant).success).toBe(false);
  });

  it.each(families)("rejects other versions of $label", ({ schema, wire }) => {
    for (const version of [0, 2, "1", undefined]) {
      expect(schema.safeParse({ ...wire, version }).success).toBe(false);
    }
  });

  it.each(families)("rejects $label with any field missing", ({ schema, wire }) => {
    for (const key of Object.keys(wire)) {
      const { [key]: _, ...rest } = wire;
      expect(schema.safeParse(rest).success).toBe(false);
    }
  });

  it("has every action, and no other", () => {
    const actions = [
      "share", "invite", "claim", "approve", "revoke", "leave", "end", "aiAccess", "login", "logout", "history", "send",
      "typing", "cancel", "consent", "archive", "restore", "download", "attachment", "createTree", "resolve", "grantFile",
      "grantOrigin", "retry", "files", "held", "heldFile",
    ];
    expect(new Set(requests.map(([action]) => action))).toEqual(new Set(actions));
    expect(TeamRequestSchema.options.map((option) => option.shape.action.value).sort()).toEqual(actions.sort());
  });

  it("requires a target member to change AI access", () => {
    for (const body of [{ allowed: true }, { member: "../me" }, { member: "me", allowed: 1 }, { role: "owner" }]) {
      expect(request("aiAccess", body)).toBe(false);
    }
  });

  it("carries only the host's public built-in model choices in private AI access replies", () => {
    const body = { member: "member-1", allowed: true, catalogs: [catalog] };
    const reply = TeamResponseSchema.parse({ ...envelope, type: "aiAccess", body });
    if (reply.type !== "aiAccess") throw new Error("Wrong response");
    const choices: ProviderCatalogSnapshot[] = reply.body.catalogs;
    expect(choices).toEqual([catalog]);
    expect(event("aiAccess", body)).toBe(false);
    for (const bad of [
      { binaryPath: "/usr/bin/cli" }, { provider: "custom" }, { enabled: false }, { available: false },
      { error: { message: "private" } }, { accessModes: ["root"] },
      { models: [{ ...model, provider: "claude" }] }, { models: [{ ...model, id: "/Users/dev/model" }] },
      { models: [{ ...model, description: "private" }] },
    ]) {
      expect(response("aiAccess", { ...body, catalogs: [{ ...catalog, ...bad }] })).toBe(false);
    }
  });

  it("does not let a client say who it is", () => {
    const wire = { ...envelope, action: "send", body: send };
    for (const [key, value] of Object.entries({
      role: "owner", actor: { share: "share-1", member: "owner", role: "owner", epoch: 1 }, member: "owner", epoch: 1,
    })) {
      for (const variant of withExtraKey(wire, key, value)) {
        expect(TeamRequestSchema.safeParse(variant).success).toBe(false);
      }
    }
    const claim = { invite: "invite-1", secret, name: "Dana" };
    expect(request("claim", { ...claim, device: "device-1" })).toBe(false);
    // @ts-expect-error A request has no role.
    const role = (value: TeamRequest) => value.role;
    expect(role).toBeTypeOf("function");
  });

  it("does not accept the body of another action", () => {
    expect(request("cancel", { member: "member-1" })).toBe(false);
    expect(request("revoke", { run: "run-1" })).toBe(false);
    expect(request("invite", { op: "approve", invite: "invite-1", device: "device-1" })).toBe(false);
    expect(request("approve", { op: "approve", invite: "invite-1" })).toBe(false);
    expect(request("approve", { op: "reject", invite: "invite-1" })).toBe(false);
  });

  it("does not accept a path or an empty value as an ID", () => {
    for (const run of ["", "/Users/dev/app", "../run", "a/b", "a.b", "a b", "run\n", "-run", "r".repeat(129), 1, null]) {
      expect(request("cancel", { run })).toBe(false);
      expect(TeamRequestSchema.safeParse({ ...envelope, share: run, action: "leave", body: {} }).success).toBe(false);
      expect(TeamRequestSchema.safeParse({ ...envelope, request: run, action: "leave", body: {} }).success).toBe(false);
    }
  });

  it("carries only paths inside the shared tree", () => {
    for (const path of ["a", ".gitignore", "a..b/c", "src/with space.ts", "\uD55C/a.ts"]) {
      expect(request("download", { tree: "tree-1", path })).toBe(true);
    }
    for (const path of [
      "", "/Users/dev/app/a.ts", "..", "../a", "a/../b", "a/..", ".", "./a", "a//b", "a/", "~/a", "~",
      "C:\\a", "..\\a", "a\0b", "a\nb", "a\n", "a".repeat(1025),
    ]) {
      expect(request("download", { tree: "tree-1", path })).toBe(false);
      expect(event("file", { of: "access", tree: "tree-1", path, shared: true })).toBe(false);
    }
  });

  it("lists and asks only about paths and IDs inside the share", () => {
    expect(request("files", { tree: "tree-1", cursor: "../a" })).toBe(false);
    expect(request("held", { tree: "tree-1", change: "a/b" })).toBe(false);
    expect(response("files", { tree: "tree-1", files: ["/Users/dev/a"], next: null })).toBe(false);
    expect(response("files", { tree: "tree-1", files: Array.from({ length: 1001 }, () => "a"), next: null })).toBe(false);
    expect(response("transfer", { transfer: "t-1", state: "done", code: "failed" })).toBe(false);
    expect(response("transfer", { transfer: "t-1", state: "failed" })).toBe(false);
  });

  it("carries only exact https origins", () => {
    for (const origin of [
      "http://api.example.com", "https://api.example.com/", "https://api.example.com/path", "https://*.example.com",
      "https://user:pass@example.com", "https://API.example.com", "https://example.com:443", "https://", "*",
      "https://example.com?x=1", "https://example.com\n",
    ]) {
      expect(request("grantOrigin", { op: "grant", origin, purpose: "Test data", policy: 2 })).toBe(false);
    }
  });

  it("needs text or an attachment to send", () => {
    const { attachments, ...rest } = send;
    expect(request("send", { ...rest, text: " \n" })).toBe(false);
    expect(request("send", { ...rest, text: "", attachments: [] })).toBe(false);
    expect(request("send", { ...rest, text: "", attachments })).toBe(true);
    expect(request("send", { ...rest, tree: undefined })).toBe(false);
    expect(request("send", { ...rest, chat: undefined })).toBe(false);
  });

  it("accepts every chat provider and permission mode", () => {
    for (const provider of CHAT_PROVIDER_IDS) expect(request("login", { provider })).toBe(true);
    for (const mode of PermissionModeSchema.options) expect(request("send", { ...send, mode })).toBe(true);
    expect(request("login", { provider: "other" })).toBe(false);
    expect(request("send", { ...send, mode: "root" })).toBe(false);
  });

  it("approves a tool only once", () => {
    const permission = { to: "permission", run: "run-1", permission: "permission-1" };
    expect(request("consent", { ...permission, decision: "deny" })).toBe(true);
    expect(request("consent", { ...permission, decision: "allow_session" })).toBe(false);
  });

  it("rejects sequence numbers and revisions that cannot be ordered", () => {
    for (const bad of [-1, 1.5, 2 ** 53, "1", null]) {
      expect(request("history", { of: "events", after: bad, limit: 10 })).toBe(false);
      expect(TeamEventSchema.safeParse({
        ...envelope, seq: bad, type: "limit", body: { run: "run-1", state: "waiting" },
      }).success).toBe(false);
      expect(request("resolve", { tree: "tree-1", change: "change-1", revision: bad, resolution: "retry" })).toBe(false);
    }
    expect(TeamEventSchema.safeParse({
      ...envelope, seq: 0, type: "limit", body: { run: "run-1", state: "waiting" },
    }).success).toBe(false);
    for (const limit of [0, 501]) expect(request("history", { of: "events", after: 0, limit })).toBe(false);
  });

  it("rejects names that could imitate another member", () => {
    for (const name of ["", " ", " Dana", "Dana ", "Da\u202Ena", "Da\u200Bna", "Da\nna", "D".repeat(81)]) {
      expect(request("claim", { invite: "invite-1", secret, name })).toBe(false);
    }
  });

  it("rejects an invite secret that could be guessed", () => {
    expect(request("claim", { invite: "invite-1", secret: "short", name: "Dana" })).toBe(false);
  });

  it("has no shared event for sign-in, invites or owner approvals", () => {
    for (const [type, body] of responses) {
      if (type === "error") continue;
      expect(event(type, body)).toBe(false);
      for (const shared of ["state", "chat", "file", "permission", "limit", "error"]) {
        if (type !== "history") expect(event(shared, body)).toBe(false);
      }
    }
    expect(event("limit", { run: "run-1", state: "waiting", resumeAt: at })).toBe(false);
    expect(event("permission", { run: "run-1", permission: "permission-1", state: "waiting", detail: "pnpm test" })).toBe(false);
    expect(event("file", {
      of: "change", tree: "tree-1", change: "change-1", run: "run-1", state: "held", revision: 1, reason: "conflict",
      files: [{ path: "src/app.ts", change: "modified" }],
    })).toBe(false);
  });

  it("does not carry the host's own chat and workspace objects", () => {
    expect(event("chat", {
      sessionId: "chat-1", workspaceId: "tree-1", provider: "codex", nativeId: "native-1", title: "Login",
      cwd: "/Users/dev/app", activeAccountId: "account-1", messages: [], updatedAt: at,
    })).toBe(false);
    expect(event("state", { id: "tree-1", name: "app", cwd: "/Users/dev/app", createdAt: at, updatedAt: at })).toBe(false);
  });

  it("keeps a history page to the one chat it names", () => {
    const item = { of: "message", ...place, ...message };
    const page = (other: Json) => response("history", { ...place, next: null, items: [item, other] });
    expect(page(item)).toBe(true);
    expect(page({ ...item, tree: "tree-2" })).toBe(false);
    expect(page({ ...item, chat: "chat-2" })).toBe(false);
  });

  it("shows the owner a file to be shared without its upload ID or place on the host", () => {
    const file = { ...place, attachment: "a-1", name: "plan.pdf", mimeType: "application/pdf", size: 12 };
    const preview = responses.find(([type]) => type === "preview")![1];
    const shown = (attachment: object) => response("preview", { ...preview, attachments: [attachment] });
    expect(shown(file)).toBe(true);
    for (const extra of [{ id: "u".repeat(32) }, { path: "/Users/dev/a" }]) {
      expect(shown({ ...file, ...extra })).toBe(false);
    }
    expect(shown({ ...file, name: "../a" })).toBe(false);
    expect(shown({ attachment: "a-1", name: "plan.pdf", mimeType: "application/pdf", size: 12 })).toBe(false);
  });

  it("names a message's file only by reference, name, type and size", () => {
    const file = { attachment: "a-1", name: "plan.pdf", mimeType: "application/pdf", size: 12 };
    const sent = (attachments: unknown) => event("chat", { of: "message", ...place, ...message, attachments });
    expect(sent([file])).toBe(true);
    for (const extra of [{ id: "u".repeat(32) }, { path: "/Users/dev/a" }, { url: "https://example.com/a" }]) {
      expect(sent([{ ...file, ...extra }])).toBe(false);
    }
    expect(sent([{ ...file, attachment: "../a" }])).toBe(false);
    expect(sent([{ ...file, mimeType: "/Users/dev/a" }])).toBe(false);
    expect(sent([{ ...file, mimeType: "text/plain; name=a" }])).toBe(false);
    expect(sent([{ ...file, name: "a\nb" }])).toBe(false);
    expect(sent([{ ...file, name: "../a.pdf" }])).toBe(false);
    expect(sent([{ ...file, size: -1 }])).toBe(false);
    expect(sent([])).toBe(false);
    expect(sent(Array.from({ length: 101 }, () => file))).toBe(false);
  });

  it("does not link a sign-in to anything but a plain https page", () => {
    for (const verificationUrl of [
      "http://example.com/device", "javascript:alert(1)", "https://user:pass@example.com/device", "file:///Users/dev/a",
    ]) {
      expect(response("login", { state: "pending", provider: "codex", verificationUrl, userCode: "ABCD-1234" })).toBe(false);
    }
  });
});
