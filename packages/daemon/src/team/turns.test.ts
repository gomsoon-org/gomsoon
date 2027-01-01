/**
 * Requests in a shared project, from the request to the kept result. The journal,
 * membership, snapshot, history, sign-in and provider modules are the real ones.
 * Only the Linux VM and the provider CLI inside it are stand-ins: no VM, account,
 * network or provider is used.
 */
import { setRunAccess } from "./ai-fixture.test-support.js";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  TeamEventSchema, TeamResponseSchema, type Actor, type ChatSessionState, type TeamEvent, type TeamRequest,
  type TeamResponse, type TeamTyping,
} from "@gomsoon/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentStore } from "../attachments/store.js";
import { identityKey } from "./identity.js";
import { providerSession, revokeLogin } from "./login.js";
import { ProviderRunError, runProvider } from "./provider.js";
import { handoff } from "./context.js";
import { ownerDesk, teamRequest, type OwnerHost } from "./commands.js";
import { publicationQueue } from "./conflicts.js";
import { allowDestination, allowedDestinations, Egress } from "./egress.js";
import { approveInvite, createInvite, enroll } from "./enrollment.js";
import { resultWriter, sourceFrames } from "./guest-files.js";
import type { CliEvents, CommandIo } from "./guest.js";
import { attachmentRef, follow, history } from "./history.js";
import { closeTeam, actorFor, leave, memberLogin, removeMember } from "./roster.js";
import { openTeam, transact, readRecorder, readGroups } from "./journal.js";
import { createSharing, type Sharing, type SharingHost } from "./share.js";
import { replay, watch } from "./timeline.js";
import { accept, archive, chatContext, canStop, collected, createTurns, restore, type TurnsHost } from "./turns.js";

const host = vi.hoisted(() => ({
  openGuest: undefined as unknown as (run: string, image: string) => Promise<unknown>,
}));
vi.mock("./guest.js", () => ({
  openGuest: (run: string, image: string) => host.openGuest(run, image),
  startCli: async (guest: { attach(events: CliEvents): unknown }, events: CliEvents) => guest.attach(events),
  guestEgress: (guest: { egress: Egress }) => guest.egress,
}));

type Message = { id?: number | string; method?: string; params?: any; result?: any; error?: any };

/** One turn the CLI was asked for; the test decides what happens in it. */
interface Turn {
  member: string;
  prompt: string;
  tools: string[];
  interrupted: boolean;
  say(text: string): void;
  tool(name: string, args: unknown): Promise<any>;
  finish(status?: string, errorInfo?: unknown): void;
}

let turns: Turn[] = [];
let vms: FakeVm[] = [];
/** Set on every project VM made from here on. */
let broken = { collect: false, unsupported: false, sealed: false };

class FakeVm {
  readonly egress = new Egress(async () => {});
  readonly log: string[] = [];
  closed = false;
  member = "";
  /** Each command as it was given. */
  readonly commands: string[][] = [];
  /** An install here lasts until it is told to stop. */
  slowInstall = false;
  failCollect = broken.collect;
  private events?: CliEvents;
  private sources: string[] = [];
  private threads = 0;
  private asked = 0;
  private readonly tools = new Map<string, string[]>();
  private readonly answers = new Map<string, (message: Message) => void>();

  constructor(readonly run: string, readonly image: string, readonly work: string) {}

  async stage(root: string) {
    this.log.push("stage");
    this.sources.push(root);
    await cp(root, this.work, { recursive: true, verbatimSymlinks: true });
  }

  /** Only what the file tools of a run ask for; any other command does nothing. */
  async exec(argv: string[], io?: CommandIo) {
    this.log.push("exec");
    this.commands.push(argv);
    if (argv[0] !== "node") {
      if (argv[0] === "read-project") io?.readFiles?.(["src/app.ts", ".env", "../outside"]);
      io?.output?.(Buffer.from("ran " + argv.join(" ")));
      return 0;
    }
    // As Node reads it: before "--", a leading dash is one of its own options and not a name.
    const at = argv[3] === "--" ? 4 : 3;
    if (at === 3 && argv[3]!.startsWith("-")) return 9;
    const path = join(this.work, argv[at]!);
    if (io?.input) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, io.input);
    } else {
      io?.output?.(await readFile(path));
    }
    return 0;
  }

  async install(io: CommandIo = {}) {
    this.log.push("install");
    io.output?.(Buffer.from("added 1 package\n"));
    if (!this.slowInstall) return 0;
    await io.cancel;
    this.log.push("install stopped");
    return 130;
  }

  async collect(into: string) {
    this.log.push("collect");
    if (this.failCollect) throw new Error("Guest refused: the results could not be read");
    const writer = await resultWriter(into, ...this.sources);
    for await (const frame of await sourceFrames(this.work)) await writer.add(frame);
    if (broken.unsupported) await writer.add({ t: "unsupported", path: "pipe" });
    await writer.finish();
    // The real writer gives a folder its mode last, whatever that allows.
    if (broken.sealed) await chmod(join(into, "src"), 0o000);
    return writer.links;
  }

  async close() {
    this.log.push("close");
    this.closed = true;
    this.egress.close();
    this.events?.end();
  }

  attach(events: CliEvents) {
    this.events = events;
    return { write: async (text: string) => { for (const row of text.trim().split("\n")) this.accept(JSON.parse(row)); } };
  }

  private emit(message: object) {
    if (!this.closed) this.events!.data(JSON.stringify(message) + "\n");
  }

  private accept(message: Message) {
    if (message.method === undefined) return this.answers.get(String(message.id))?.(message);
    if (message.id === undefined) return;
    const reply = (result: unknown) => queueMicrotask(() => this.emit({ id: message.id, result }));
    switch (message.method) {
      case "account/login/start":
        reply({
          type: "chatgptDeviceCode", loginId: "login-1", userCode: "ABCD-12345",
          verificationUrl: "https://auth.openai.com/codex/device",
        });
        queueMicrotask(() => queueMicrotask(() =>
          this.emit({ method: "account/login/completed", params: { loginId: "login-1", success: true } })));
        return;
      case "account/read": return reply({ account: { type: "chatgpt" } });
      case "thread/start": {
        const id = "thread-" + this.run + "-" + ++this.threads;
        this.tools.set(id, message.params.dynamicTools.map((tool: { name: string }) => tool.name));
        return reply({ isolatedDynamicTools: true, instructionSources: [], thread: { id } });
      }
      case "turn/start": {
        const threadId: string = message.params.threadId;
        const notify = (method: string, params: object) => this.emit({ method, params: { threadId, ...params } });
        const turn: Turn = {
          member: this.member,
          prompt: message.params.input[0].text,
          tools: this.tools.get(threadId)!,
          interrupted: false,
          say: (delta) => notify("item/agentMessage/delta", { delta }),
          tool: (tool, args) => new Promise((resolve) => {
            const id = "s" + this.run + ++this.asked;
            this.answers.set(id, (answer) => resolve(answer.result));
            this.emit({ id, method: "item/tool/call", params: { threadId, tool, arguments: args } });
          }),
          finish: (status = "completed", codexErrorInfo?) => notify("turn/completed", {
            turn: { status, error: codexErrorInfo ? { codexErrorInfo } : null },
          }),
        };
        turns.push(turn);
        this.turnsById.set(threadId, turn);
        return reply({ turn: { id: "turn-" + threadId } });
      }
      case "turn/interrupt":
        this.turnsById.get(message.params.threadId)!.interrupted = true;
        return reply({});
      default: return reply({});
    }
  }
  private readonly turnsById = new Map<string, Turn>();
}

const temporary: string[] = [];
let works = "";
host.openGuest = async (run, image) => {
  const work = join(works, "vm-" + vms.length);
  await mkdir(work);
  const vm = new FakeVm(run, image, work);
  vms.push(vm);
  return vm;
};
const projectVms = () => vms.filter((vm) => vm.image === "default");

async function folder() {
  const path = await realpath(await mkdtemp(join(tmpdir(), "team-turns-")));
  temporary.push(path);
  return path;
}

async function until<T>(probe: () => T | Promise<T>): Promise<NonNullable<T>> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

let sharing: Sharing | undefined;
afterEach(async () => {
  broken = { collect: false, unsupported: false, sealed: false };
  for (const vm of vms) vm.failCollect = false;
  await sharing?.close();
  sharing = undefined;
  turns = [];
  vms = [];
  while (temporary.length) await rm(temporary.pop()!, { recursive: true, force: true });
});

const NOW = "2026-01-01T00:00:00.000Z";

/** A shared project with its owner and one member, both signed in to their own accounts. */
async function shared(
  imported: Record<string, Partial<ChatSessionState>> = {},
  runtime: SharingHost["runtime"] = {},
) {
  works = await folder();
  const home = await folder();
  const repo = await folder();
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "src/app.ts"), "one\n");
  await writeFile(join(repo, ".env"), "SECRET=1\n");

  const archived = new Set<string>();
  const published: { share: string; run: string; completed: string[] }[] = [];
  /** The turn of their own that the owner has going in a chat. */
  const turning = new Map<string, string>();
  /** Stands for whatever happens between the daemon's look at a chat and its putting it away. */
  const meanwhile = { archive: () => {} };
  const hostChats = new Map(Object.entries(imported).map(([id, state]) => [id, {
    sessionId: id, workspaceId: "ws-1", provider: "claude", title: "Before sharing", cwd: repo, mode: "full",
    status: "idle", activeTurnId: null, quotaWait: null, pendingPermissions: [], messages: [],
    transcriptTruncated: false, error: null, updatedAt: NOW, revision: 1, ...state,
  } as ChatSessionState]));
  const sharingHost: SharingHost = {
    runtime,
    homeDir: home,
    workspaces: {
      allWorkspaces: () => [{ id: "ws-1", name: "repo", cwd: repo, createdAt: NOW, updatedAt: NOW }],
      settled: async () => {},
    },
    chats: {
      list: () => [...hostChats].map(([id, state]) => ({ id, cwd: state.cwd, archived: archived.has(id) })),
      read: async (id) => ({ state: hostChats.get(id)!, truncated: false }),
      isBusy: (id) => turning.has(id),
      activeTurn: (id) => turning.get(id) ?? null,
      isArchived: (id) => archived.has(id),
      waitForIdle: async () => {},
      setArchived: async (id, on, stops) => {
        meanwhile.archive();
        // As the daemon does it: a turn that was not listed is left alone, and so is the chat.
        if (on && turning.has(id) && turning.get(id) !== stops) return false;
        if (on) archived.add(id);
        else archived.delete(id);
        return true;
      },
    },
    automations: async () => [],
    setups: () => [],
    publish: async (share, run) => {
      published.push({ share, run, completed: await transact(share, (state) => [...state.completed]) });
    },
  };
  sharing = createSharing(sharingHost);
  await sharing.open();
  const preview = await sharing.preview("ws-1");
  const share = await sharing.startShare("ws-1", preview.preview);
  const owner = (await actorFor(share, "host"))!;
  const link = await createInvite(owner);
  await enroll(share, link.invite, "device-b", "Sam", link.secret);
  await approveInvite(owner, link.invite, "device-b");
  const member = await setRunAccess(owner, (await actorFor(share, "device-b"))!);
  for (const actor of [owner, member]) {
    expect(await memberLogin(actor, "codex")).toBe("ready");
    vms.at(-1)!.member = actor.member;
  }
  return { home, repo, share, owner, member, archived, turning, meanwhile, published, host: sharingHost };
}

let requests = 0;
type Send = Extract<TeamRequest, { action: "send" }>;
const send = (actor: Actor, text: string, body: Partial<Send["body"]> = {}): Send => ({
  version: 1, share: actor.share, request: "req-" + ++requests, action: "send",
  body: { tree: "ws-1", chat: null, provider: "codex", text, mode: "auto", ...body },
});
const consent = (actor: Actor, run: string, permission: string, decision: "allow_once" | "deny"): TeamRequest => ({
  version: 1, share: actor.share, request: "req-" + ++requests, action: "consent",
  body: { to: "permission", run, permission, decision },
});
const cancel = (actor: Actor, run: string): TeamRequest =>
  ({ version: 1, share: actor.share, request: "req-" + ++requests, action: "cancel", body: { run } });
const retry = (actor: Actor, run: string): TeamRequest =>
  ({ version: 1, share: actor.share, request: "req-" + ++requests, action: "retry", body: { run } });
const archiving = (actor: Actor, chat: string, confirmation?: string) => ({
  version: 1 as const, share: actor.share, request: "req-" + ++requests, action: "archive" as const,
  body: { tree: "ws-1", chat, ...(confirmation ? { confirmation } : {}) },
});
const restoring = (actor: Actor, chat: string) => ({
  version: 1 as const, share: actor.share, request: "req-" + ++requests, action: "restore" as const,
  body: { tree: "ws-1", chat },
});

const record = (share: string) => transact(share, (state) => structuredClone(state));
const runOf = async (share: string, id: string) => (await record(share)).runs!.find((run) => run.id === id)!;
/** The run has ended and its end is in the history. */
const ended = (share: string, id: string) => until(async () => {
  const run = await runOf(share, id);
  return run.reported && run;
});
const statesOf = (events: TeamEvent[], run: string) => events.flatMap((event) =>
  event.type === "state" && event.body.of === "run" && event.body.run === run ? [event.body.state] : []);
const texts = (events: TeamEvent[], run: string) => {
  const messages = new Map<string, string>();
  for (const event of events) {
    if (event.type !== "chat" || (event.body.of !== "message" && event.body.of !== "delta")) continue;
    if (event.body.run !== run || (event.body.of === "message" && event.body.role !== "assistant")) continue;
    messages.set(event.body.message, (messages.get(event.body.message) ?? "") + event.body.text);
  }
  return [...messages.values()].join("");
};
const chatOf = async (actor: Actor, run: string) => (await runOf(actor.share, run)).chat;
const turn = (at: number) => until(() => turns[at]);
const eventTypes = (events: TeamEvent[], type: TeamEvent["type"]) => events.filter((event) => event.type === type);
type Message_ = TeamEvent | TeamTyping | TeamResponse;
type Question = Extract<TeamResponse, { type: "permission" }>;
/** The questions put to one connection, as against the shared events that one is waiting. */
const questions = (messages: Message_[]) => messages.filter((message): message is Question =>
  message.type === "permission" && "body" in message && "tool" in message.body);
const connect = (actor: Actor) => {
  const got: Message_[] = [];
  return { got, link: watch(actor, (message) => got.push(message)) };
};
const waits = async (actor: Actor) => eventTypes(await history(actor, 0), "permission")
  .map((event) => (event.body as { state: string }).state);

it("keeps repeated wide searches out of the membership journal and groups paths by command", async () => {
  const h = await shared();
  const files: [string, string][] = Array.from({ length: 5000 }, (_, i) =>
    ["src/example-" + i + ".ts", "0:" + "a".repeat(64)]);
  const folder = join(h.home, "team");
  for (let i = 0; i < 4; i++) {
    const id = await accept(h.member, send(h.member, "Check"));
    (await turn(i)).finish();
    await ended(h.share, id);
    const call = "c-" + id + "-1";
    const append = readRecorder(h.share, id);
    const first = await append([[call, files]]);
    const next = await append([["c-" + id + "-2", [["more.txt", "0:" + "b".repeat(64)]]]]);
    await transact(h.share, state => { state.runs!.find(run => run.id === id)!.readIndex = next; });
    expect(await readGroups(h.share, id, first)).toEqual([[call, files]]);
    expect((await readGroups(h.share, id, next))[1]![1][0]![0]).toBe("more.txt");
    const kept = await readFile(join(folder, h.share + ".json"), "utf8");
    expect(kept).not.toContain("example-");
    expect(kept.length).toBeLessThan(32_768);
  }
  const names = (await readdir(folder)).filter(name => name.endsWith(".reads"));
  expect(names).toHaveLength(4);
  for (const name of names) {
    const file = join(folder, name);
    expect((await stat(file)).mode & 0o077).toBe(0);
    const contents = await readFile(file, "utf8");
    expect(contents.match(/c-run-/g)).toHaveLength(2);
  }
}, 30_000);

it("does not publish successful file access when the private record cannot be committed", async () => {
  const h = await shared();
  const run = await accept(h.member, send(h.member, "Read it"));
  const only = await turn(0);
  // An existing file must never be replaced by a new writer for this run.
  const index = await readRecorder(h.share, run)([["previous", [["previous.txt", "unchanged"]]]]);
  await only.tool("read_file", { path: "src/app.ts" });
  only.finish();
  expect(await ended(h.share, run)).toMatchObject({ state: "failed" });
  const events = await history(h.owner, 0);
  expect(events.some(e => e.type === "chat" && e.body.of === "tool" && e.body.status === "done")).toBe(false);
  expect(await readGroups(h.share, run, index)).toEqual([["previous", [["previous.txt", "unchanged"]]]]);
});

it("fails closed on missing or damaged read metadata only in its own chat", async () => {
  const h = await shared({ unrelated: {} });
  const id = await accept(h.member, send(h.member, "Read it"));
  const only = await turn(0);
  await only.tool("read_file", { path: "src/app.ts" });
  only.finish();
  await ended(h.share, id);
  const run = await runOf(h.share, id);
  const folder = join(h.home, "team");
  const file = (await readdir(folder)).find(name => name.endsWith(".reads"));
  expect(file).toBeTruthy();
  const path = join(folder, file!);
  const data = await readFile(path, "utf8");
  expect(data).toContain("src/app.ts");
  const context = () => chatContext(h.owner, "ws-1", run.chat);
  await writeFile(path, data.replace("app.ts", "bad.ts"));
  await expect(context()).rejects.toMatchObject({ code: "failed" });
  await expect(chatContext(h.member, "ws-1", "unrelated")).resolves.toMatchObject({ version: null });
  await rm(path);
  await expect(context()).rejects.toMatchObject({ code: "failed" });
  await expect(accept(h.member, send(h.member, "Continue", { chat: run.chat }))).rejects.toMatchObject({ code: "failed" });
  expect(turns).toHaveLength(1);
});

it("goes on from damaged read records only once the author has acknowledged it", async () => {
  const h = await shared({ unrelated: {} });
  const id = await accept(h.member, send(h.member, "Read it"));
  const only = await turn(0);
  await only.tool("read_file", { path: "src/app.ts" });
  only.finish();
  await ended(h.share, id);
  const chat = await chatOf(h.member, id);
  const stopped = await accept(h.member, send(h.member, "Stop this", { chat }));
  await turn(1);
  await accept(h.member, cancel(h.member, stopped));
  await ended(h.share, stopped);
  const folder = join(h.home, "team");
  const file = join(folder, (await readdir(folder)).find(name => name.endsWith(".reads"))!);
  const damaged = (await readFile(file, "utf8")).replace("app.ts", "bad.ts");
  await writeFile(file, damaged);
  const desk = ownerDesk({ requests: join(h.home, "starts.json") } as OwnerHost);
  const context = () => chatContext(h.member, "ws-1", chat, undefined, true);
  const next = (checked?: string | null) =>
    accept(h.member, send(h.member, "Continue", { chat, ...(checked === undefined ? {} : { checked }) }));

  const found = await context();
  expect(found).toMatchObject({ unreadable: true, paths: [], version: expect.stringMatching(/^lost-[0-9a-f]{32}$/) });
  expect(await context()).toEqual(found);
  const [told] = await desk.request({
    version: 1, share: h.share, request: "lost-context", action: "history",
    body: { of: "context", tree: "ws-1", chat, recover: true },
  });
  expect(told).toMatchObject({ type: "context", body: { unreadable: true } });
  expect(TeamResponseSchema.safeParse(told).success).toBe(true);
  // Another chat is neither held up nor told anything.
  const other = await chatContext(h.member, "ws-1", "unrelated", undefined, true);
  expect(other).toEqual({ member: h.member.member, paths: [], version: null });

  // A client that knows nothing of this is refused as before, and so is a retry.
  await expect(next()).rejects.toMatchObject({ code: "failed" });
  await expect(next(null)).rejects.toMatchObject({ code: "stale" });
  await expect(next("lost-" + "0".repeat(32))).rejects.toMatchObject({ code: "stale" });
  await expect(accept(h.member, retry(h.member, stopped))).rejects.toMatchObject({ code: "failed" });
  expect(turns).toHaveLength(2);

  const run = await next(found.version);
  const after = await turn(2);
  expect(after.prompt).toContain("Do not assume any file is unchanged");
  await after.tool("write_file", { path: "src/later.ts", content: "later\n" });
  after.finish();
  await ended(h.share, run);
  // Nothing that was kept is thrown away or rewritten.
  expect(await readFile(file, "utf8")).toBe(damaged);
  // The records stay unreadable, so it is never taken to mean that nothing changed.
  expect(await context()).toMatchObject({ unreadable: true });
  await writeFile(join(h.repo, "src/app.ts"), "external edit");
  await rm(file);
  expect(await context()).toMatchObject({ unreadable: true });
});

it("gives a later change of a file it can still follow its own acknowledgement", async () => {
  const h = await shared();
  const first = await accept(h.member, send(h.member, "Read it"));
  (await turn(0).then(async only => { await only.tool("read_file", { path: "src/app.ts" }); return only; })).finish();
  await ended(h.share, first);
  const chat = await chatOf(h.member, first);
  const folder = join(h.home, "team");
  await rm(join(folder, (await readdir(folder)).find(name => name.endsWith(".reads"))!));
  const context = () => chatContext(h.member, "ws-1", chat, undefined, true);
  const lost = await context();
  const run = await accept(h.member, send(h.member, "Read again", { chat, checked: lost.version }));
  const only = await turn(1);
  await only.tool("read_file", { path: "src/app.ts" });
  only.finish();
  await ended(h.share, run);
  expect(await context()).toEqual(lost);
  await writeFile(join(h.repo, "src/app.ts"), "external edit");
  const changed = await context();
  expect(changed).toMatchObject({ unreadable: true, paths: ["src/app.ts"] });
  expect(changed.version).not.toBe(lost.version);
  await expect(accept(h.member, send(h.member, "Go on", { chat, checked: lost.version })))
    .rejects.toMatchObject({ code: "stale" });
});

it("gives the file tools any file name as a name, never as an option", async () => {
  const h = await shared();
  await writeFile(join(h.repo, "-notes.txt"), "kept\n");
  const run = await accept(h.member, send(h.member, "Read them"));
  const only = await turn(0);
  expect(await only.tool("read_file", { path: "-notes.txt" }))
    .toMatchObject({ success: true, contentItems: [{ text: "kept\n" }] });
  expect(await only.tool("write_file", { path: "./-new.txt", content: "new\n" })).toMatchObject({ success: true });
  expect(await only.tool("read_file", { path: "./../outside" })).toMatchObject({ success: false });
  expect(projectVms()[0]!.commands.map((argv) => argv.slice(3)))
    .toEqual([["--", "./-notes.txt"], ["--", "./-new.txt"]]);
  only.finish();
  await ended(h.share, run);
  const kept = (await collected(h.share, run))!;
  expect(await readFile(join(kept.result, "-new.txt"), "utf8")).toBe("new\n");
});

it("follows a file named with a leading ./ as the same file", async () => {
  const h = await shared();
  const run = await accept(h.member, send(h.member, "Read it"));
  const chat = await chatOf(h.member, run);
  const only = await turn(0);
  expect(await only.tool("read_file", { path: "./src/./app.ts" })).toMatchObject({ success: true });
  only.finish();
  await ended(h.share, run);
  const calls = (await history(h.owner, 0)).flatMap((event) =>
    event.type === "chat" && event.body.of === "tool" && event.body.status === "done" ? [event.body.detail] : []);
  expect(calls).toEqual(["src/app.ts"]);
  await writeFile(join(h.repo, "src/app.ts"), "external edit");
  expect((await chatContext(h.member, "ws-1", chat)).paths).toEqual(["src/app.ts"]);
});

it("queues nothing of a plan for publication, whatever its record says", () => {
  const run = (id: string, mode: string) => ({ id, mode, held: null, changed: true });
  const state = { completed: ["a", "b"], runs: [run("a", "plan"), run("b", "auto")], publications: [] };
  expect(publicationQueue(state as unknown as Parameters<typeof publicationQueue>[0])).toEqual(["b"]);
});

it("keeps command reads private and scoped to actual staged files rather than argument text", async () => {
  const h = await shared();
  await writeFile(join(h.repo, "unrelated"), "not read");
  const run = await accept(h.member, send(h.member, "Check this"));
  const chat = await chatOf(h.member, run);
  const only = await turn(0);
  expect(await only.tool("run_command", { argv: ["read-project", "unrelated"] })).toMatchObject({ success: true });
  only.finish();
  await ended(h.share, run);
  expect(JSON.stringify(await history(h.owner, 0))).not.toContain("src/app.ts");
  await writeFile(join(h.repo, "unrelated"), "changed");
  expect((await chatContext(h.member, "ws-1", chat)).paths).toEqual([]);
  await writeFile(join(h.repo, "src/app.ts"), "changed");
  expect((await chatContext(h.member, "ws-1", chat)).paths).toEqual(["src/app.ts"]);
  const recorded = await runOf(h.share, run);
  expect(recorded.used).toBeUndefined();
  const groups = await readGroups(h.share, run, recorded.readIndex!);
  expect(groups.flatMap(([, files]) => files.map(([name]) => name))).toEqual(["src/app.ts"]);
  await writeFile(join(h.repo, ".gomsoonignore"), "src/app.ts\n");
  expect((await chatContext(h.member, "ws-1", chat)).paths).toEqual([]);
});

it("compares only successful file tools against the copy they saw, even during a live turn", async () => {
  const h = await shared();
  const run = await accept(h.member, send(h.member, "Read it"));
  const chat = await chatOf(h.member, run);
  const only = await turn(0);
  expect(await only.tool("read_file", { path: "src/app.ts" })).toMatchObject({ success: true });
  await until(async () => (await history(h.owner, 0)).some(e =>
    e.type === "chat" && e.body.of === "tool" && e.body.status === "done"));
  const context = () => chatContext(h.member, "ws-1", chat);
  expect((await context()).version).toBeNull();
  await writeFile(join(h.repo, "src/app.ts"), "external edit");
  const changed = await context();
  expect(changed.paths).toEqual(["src/app.ts"]);
  only.finish();
  await ended(h.share, run);
  expect(await context()).toEqual(changed);
  await writeFile(join(h.repo, ".gomsoonignore"), "src/app.ts\n");
  expect((await context()).paths).toEqual([]);
  await rm(join(h.repo, ".gomsoonignore"));
  await rm(join(h.repo, "src/app.ts"));
  expect((await context()).paths).toEqual(["src/app.ts"]);
});

describe("who may stop a run", () => {
  it("does not transfer approval to a different member", () => {
    const b: Actor = { share: "s", member: "b", role: "member", epoch: 2 };
    expect(canStop(b, "a")).toBe(false);
    expect(canStop(b, "b")).toBe(true);
    expect(canStop({ share: "s", member: "o", role: "owner", epoch: 1 }, "a")).toBe(false);
  });
});

/** Events of one chat, as the history holds them. */
function said(bodies: { type: TeamEvent["type"]; body: unknown }[]): TeamEvent[] {
  return bodies.map((event, at) =>
    ({ version: 1, share: "s", request: "r", seq: at + 1, ...event }) as TeamEvent);
}
const place = { tree: "t", chat: "c" };
const asked = (run: string, member: string, text: string) => [
  { type: "chat" as const, body: {
    of: "message", ...place, message: "u-" + run, member, run, role: "user", text, createdAt: NOW,
  } },
  { type: "state" as const, body: { of: "run", ...place, run, member, provider: "codex", state: "running" } },
];
const answered = (run: string, text: string) => [
  { type: "chat" as const, body: {
    of: "message", ...place, message: "a-" + run, member: "m1", run, role: "assistant", text, createdAt: NOW,
  } },
];
const state = (run: string, member: string, to: string) =>
  ({ type: "state" as const, body: { of: "run", ...place, run, member, provider: "codex", state: to } });

describe("handing a conversation on", () => {
  it("tells each result, what became of its changes and what is still running", () => {
    const text = handoff(said([
      ...asked("run-secret-1", "member-secret-a", "make it red"),
      ...answered("run-secret-1", "Made it "),
      { type: "chat", body: { of: "delta", ...place, message: "a-run-secret-1", run: "run-secret-1", text: "red." } },
      state("run-secret-1", "member-secret-a", "completed"),
      ...asked("run-secret-2", "member-secret-b", "make it blue"),
      state("run-secret-2", "member-secret-b", "cancelled"),
      { type: "file", body: {
        of: "change", tree: "t", change: "run-secret-2", run: "run-secret-2", revision: 0, state: "held",
        reason: "interrupted",
      } },
      ...asked("run-secret-3", "member-secret-b", "add tests"),
    ]));
    expect(text).toContain("make it red");
    expect(text).toContain("Made it red.");
    expect(text).toContain("not applied to the project");
    expect(text).toContain("held (interrupted)");
    expect(text).toContain("still running");
    expect(text).not.toMatch(/secret/);
  });

  it("shortens a long conversation and says where the originals are", () => {
    const events = said(Array.from({ length: 60 }, (_, at) => [
      ...asked("run-" + at, "m1", "request number " + at + " " + "x".repeat(2_000)),
      ...answered("run-" + at, "answer number " + at + " " + "y".repeat(2_000)),
      state("run-" + at, "m1", "completed"),
    ]).flat());
    const text = handoff(events);
    expect(text.length).toBeLessThan(48_000);
    expect(text).toContain("answer number 59");
    expect(text).toContain("request number 40 ");
    expect(text).toContain("read_chat");
    expect(text).toContain("chat c");
  });
});

describe("a request in a shared chat", () => {
  it("runs in its own VM and keeps the result apart from the project", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Change the app"));
    const first = await turn(0);
    const vm = projectVms()[0]!;
    expect(vm.run).toBe(run);
    expect(vm.log).toEqual(["stage"]);
    expect(await readFile(join(vm.work, "src/app.ts"), "utf8")).toBe("one\n");
    await expect(stat(join(vm.work, ".env"))).rejects.toThrow();
    expect(first.prompt).toBe("Change the app");
    expect(first.member).toBe(h.member.member);
    expect(first.tools)
      .toEqual(["run_command", "read_file", "write_file", "install_packages", "list_chats", "read_chat"]);

    await first.tool("write_file", { path: "src/app.ts", content: "two\n" });
    first.say("Do");
    first.say("ne");
    first.finish();
    const done = await ended(h.share, run);

    expect(done).toMatchObject({ state: "completed", held: null, member: h.member.member });
    expect(vm.log).toEqual(["stage", "exec", "collect", "close"]);
    expect(await readFile(join(h.repo, "src/app.ts"), "utf8")).toBe("one\n");
    const kept = (await collected(h.share, run))!;
    expect(await readFile(join(kept.result, "src/app.ts"), "utf8")).toBe("two\n");
    expect(await readFile(join(dirname(kept.snapshot.root), "base/src/app.ts"), "utf8")).toBe("one\n");
    expect(kept.links).toEqual([]);
    const state = await record(h.share);
    expect(state.completed).toEqual([run]);
    expect(state.publications).toEqual([]);
    expect(h.published).toEqual([{ share: h.share, run, completed: [run] }]);

    const events = await history(h.owner, 0);
    for (const event of events) expect(TeamEventSchema.safeParse(event).success).toBe(true);
    expect(events.map((event) => event.seq)).toEqual(events.map((_, at) => at + 1));
    expect(statesOf(events, run)).toEqual(["queued", "running", "completed"]);
    expect(texts(events, run)).toBe("Done");
    expect(eventTypes(events, "file")).toEqual([]);
    const tools = events.flatMap((event) => (event.type === "chat" && event.body.of === "tool" ? [event.body] : []));
    expect(tools.map((tool) => [tool.name, tool.status, tool.detail])).toEqual([
      ["Write", "running", "src/app.ts"], ["Write", "done", "src/app.ts"],
    ]);
    expect(JSON.stringify(events)).not.toContain(h.home);
    expect(JSON.stringify(events)).not.toContain("thread-");
  });

  it("is one run however often it is sent", async () => {
    const h = await shared();
    const request = send(h.member, "Only once");
    const [a, b] = await Promise.all([accept(h.member, request), accept(h.member, request)]);
    expect(a).toBe(b);
    (await turn(0)).finish();
    await ended(h.share, a);
    expect(await accept(h.member, request)).toBe(a);
    await expect(accept(h.member, { ...request, body: { ...request.body, text: "Something else" } }))
      .rejects.toMatchObject({ code: "invalid" });
    // The same ID from another member is that member's own request.
    const other = await accept(h.owner, { ...request });
    expect(other).not.toBe(a);
    await turn(1);
    await settle();
    expect(turns).toHaveLength(2);
    expect(projectVms()).toHaveLength(2);
  });

  it("runs beside another in the same chat and then hands both results on", async () => {
    const h = await shared();
    const one = await accept(h.member, send(h.member, "First job"));
    const first = await turn(0);
    const chat = await chatOf(h.member, one);
    const two = await accept(h.owner, send(h.owner, "Second job", { chat }));
    const second = await turn(1);
    expect(projectVms()).toHaveLength(2);
    expect(second.prompt).toContain("First job");
    expect(second.prompt).toContain("still running");
    expect(second.member).toBe(h.owner.member);

    second.say("Error: is what the log says, and I fixed it");
    second.finish();
    await ended(h.share, two);
    first.say("First done");
    first.finish();
    await ended(h.share, one);
    expect((await record(h.share)).completed).toEqual([two, one]);

    const three = await accept(h.member, send(h.member, "Third job", { chat }));
    const third = await turn(2);
    expect(third.prompt).toContain("First done");
    expect(third.prompt).toContain("Error: is what the log says, and I fixed it");
    expect(third.prompt).toContain("not applied to the project");
    expect(third.prompt).not.toContain("still running");
    expect(third.prompt.endsWith("Third job")).toBe(true);
    third.finish();
    await ended(h.share, three);
  });

  it("hands the same chat from Codex to Antigravity and back under each sender's identity", async () => {
    const accounts = new Set<string>();
    const calls: { member: string; share: string; provider: string; prompt: string }[] = [];
    const h = await shared({}, {
      providers: {
        codex: runProvider,
        antigravity: async function* (_guest, who, prompt) {
          if (!accounts.has(identityKey(who))) throw new ProviderRunError("signed_out");
          calls.push({ ...who, prompt });
          yield "The fix is in the parser.";
        },
      },
    });
    const one = await accept(h.owner, send(h.owner, "Find the cause"));
    const first = await turn(0);
    first.say("The input has a leading space.");
    first.finish();
    await ended(h.share, one);
    const chat = await chatOf(h.owner, one);
    const account = identityKey({ share: h.share, member: h.member.member, provider: "antigravity" });
    accounts.add(account);
    const follow = send(h.member, "Fix it", { chat, provider: "antigravity" });
    const two = await accept(h.member, follow);
    await ended(h.share, two);
    expect(await accept(h.member, follow)).toBe(two);
    expect(calls).toEqual([{
      share: h.share, member: h.member.member, provider: "antigravity",
      prompt: expect.stringContaining("The input has a leading space."),
    }]);
    expect(calls[0]!.prompt).toContain("Find the cause");
    expect(calls[0]!.prompt.endsWith("Fix it")).toBe(true);
    const denied = await accept(h.owner, send(h.owner, "Check", { chat, provider: "antigravity" }));
    expect(await ended(h.share, denied)).toMatchObject({ state: "failed", failure: "sign_in_required" });
    accounts.delete(account);
    const signedOut = await accept(h.member, send(h.member, "Review", { chat, provider: "antigravity" }));
    expect(await ended(h.share, signedOut)).toMatchObject({ state: "failed", failure: "sign_in_required" });
    expect(turns).toHaveLength(1);
    const three = await accept(h.owner, send(h.owner, "Verify", { chat }));
    const last = await turn(1);
    expect(last.member).toBe(h.owner.member);
    expect(last.prompt).toContain("The fix is in the parser.");
    expect(last.prompt).toContain("The input has a leading space.");
    expect(last.prompt.endsWith("Verify")).toBe(true);
    last.finish();
    await ended(h.share, three);
    await removeMember(h.owner, h.member.member);
    await expect(accept(h.member, send(h.member, "Again", { chat, provider: "antigravity" })))
      .rejects.toMatchObject({ code: "not_allowed" });
    expect(calls).toHaveLength(1);
  });

  it("stops an active request on logout without using the owner's login on retry", async () => {
    const h = await shared();
    const who = { share: h.share, member: h.member.member, provider: "codex" };
    const run = await accept(h.member, send(h.member, "Start"));
    const pending = await turn(0);
    await revokeLogin(who);
    expect(providerSession(who)).toBeUndefined();
    expect(await ended(h.share, run)).toMatchObject({ state: "failed", failure: "sign_in_required" });
    pending.say("late answer");
    const next = await accept(h.member, retry(h.member, run));
    expect(await ended(h.share, next)).toMatchObject({ state: "failed", failure: "sign_in_required" });
    expect(turns).toHaveLength(1);
    expect(texts(await history(h.owner, 0), run)).not.toContain("late answer");
    expect(providerSession({ ...who, member: h.owner.member })).toBeDefined();
  });

  it("starts nothing for a provider or model that was not proven here", async () => {
    const h = await shared();
    for (const body of [{ provider: "claude" as const }, { provider: "antigravity" as const }, { model: "some-model" }, { reasoningEffort: "high" }]) {
      await expect(accept(h.member, send(h.member, "No", body))).rejects.toMatchObject({ code: "unsupported" });
    }
    await expect(accept(h.member, send(h.member, "No", { tree: "elsewhere" })))
      .rejects.toMatchObject({ code: "not_found" });
    await expect(accept(h.member, send(h.member, "No", { chat: "chat-unknown" })))
      .rejects.toMatchObject({ code: "not_found" });
    await expect(accept(h.member, { ...send(h.member, "No"), share: "share-other" }))
      .rejects.toMatchObject({ code: "not_allowed" });
    await expect(accept({ ...h.member, epoch: 7 }, send(h.member, "No"))).rejects.toMatchObject({ code: "not_allowed" });
    await expect(accept(h.member, { ...send(h.member, "No"), extra: 1 } as TeamRequest))
      .rejects.toMatchObject({ code: "invalid" });
    expect(projectVms()).toEqual([]);
    expect((await record(h.share)).runs ?? []).toEqual([]);
  });

  it("offers the run the shared chats only, through its author's own access", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Look around"));
    const only = await turn(0);
    const chat = await chatOf(h.member, run);
    const listed = await only.tool("list_chats", {});
    expect(listed.contentItems[0].text).toContain(chat);
    const page = await only.tool("read_chat", { chat });
    expect(page.contentItems[0].text).toContain("Look around");
    expect((await only.tool("read_chat", { chat: "chat-of-someone-else" })).success).toBe(false);
    only.finish();
    await ended(h.share, run);
  });

  it("goes on with a chat from before sharing as text, whatever provider it had", async () => {
    const h = await shared({
      "chat-old": {
        nativeId: "NATIVE-SESSION-1",
        messages: [
          { id: "1", role: "user", text: "Why does it fail?", timestamp: NOW, streaming: false, toolCalls: [] },
          {
            id: "2", role: "assistant", text: "Error: ENOENT is in the log.", hostError: false, timestamp: NOW,
            streaming: false, toolCalls: [],
          },
        ],
      },
    });
    const run = await accept(h.member, send(h.member, "Continue", { chat: "chat-old" }));
    const only = await turn(0);
    expect(only.prompt).toContain("Why does it fail?");
    expect(only.prompt).toContain("Error: ENOENT is in the log.");
    expect(only.prompt).not.toContain("NATIVE-SESSION-1");
    expect(only.prompt).not.toContain(h.repo);
    only.finish();
    await ended(h.share, run);
  });

  it("names an attached file by reference and gives its text to the run", async () => {
    const h = await shared();
    const first = await accept(h.member, send(h.member, "Start"));
    (await turn(0)).finish();
    await ended(h.share, first);
    const chat = await chatOf(h.member, first);
    const uploads = new AttachmentStore(h.home);
    const upload = async (id: string, name: string, mimeType: string, bytes: Buffer) => {
      await uploads.create(chat, { uploadId: id, name, mimeType, size: bytes.length });
      await uploads.append(chat, id, 0, bytes.toString("base64"));
      return id;
    };
    const notes = await upload("a".repeat(32), "notes.txt", "text/plain", Buffer.from("remember the milk"));
    const image = await upload("b".repeat(32), "shot.png", "image/png", Buffer.from([0x89, 0x50, 0, 0xff]));

    await expect(accept(h.member, send(h.member, "See", { chat, attachments: [image] })))
      .rejects.toMatchObject({ code: "unsupported" });
    await expect(accept(h.member, send(h.member, "See", { chat, attachments: ["c".repeat(32)] })))
      .rejects.toMatchObject({ code: "not_found" });
    expect((await record(h.share)).runs).toHaveLength(1);

    const run = await accept(h.member, send(h.member, "Read it", { chat, attachments: [notes] }));
    const second = await turn(1);
    expect(second.prompt).toContain("remember the milk");
    const events = await history(h.owner, 0);
    const message = events.flatMap((event) =>
      event.type === "chat" && event.body.of === "message" && event.body.run === run ? [event.body] : [])[0]!;
    expect(message.attachments).toEqual([
      { attachment: attachmentRef(chat, notes), name: "notes.txt", mimeType: "text/plain", size: 17 },
    ]);
    expect(JSON.stringify(events)).not.toContain(notes);
    second.finish();
    await ended(h.share, run);
  });

  it("holds a result with something the host cannot take, and keeps the rest of it", async () => {
    const h = await shared();
    broken.unsupported = true;
    const run = await accept(h.member, send(h.member, "Make a pipe"));
    const only = await turn(0);
    await only.tool("write_file", { path: "src/new.ts", content: "kept\n" });
    only.finish();
    expect(await ended(h.share, run)).toMatchObject({ state: "completed", held: "unsupported" });
    const kept = (await collected(h.share, run))!;
    expect(await readFile(join(kept.result, "src/new.ts"), "utf8")).toBe("kept\n");
    expect(kept.links).toEqual([{ path: "pipe", unsupported: true }]);
    expect(h.published).toEqual([]);
    expect(eventTypes(await history(h.owner, 0), "file")).toMatchObject([
      { body: { of: "change", change: run, run, state: "held", reason: "unsupported" } },
    ]);
  });
});

describe("stopping a run", () => {
  it("is for its author alone, and keeps what it had done", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Long job"));
    const only = await turn(0);
    await only.tool("write_file", { path: "src/half.ts", content: "half\n" });
    await expect(accept(h.owner, cancel(h.owner, run))).rejects.toMatchObject({ code: "not_allowed" });
    await expect(accept(h.member, cancel(h.member, "run-unknown"))).rejects.toMatchObject({ code: "not_found" });

    expect(await accept(h.member, cancel(h.member, run))).toBe(run);
    expect(await ended(h.share, run)).toMatchObject({ state: "cancelled", held: "interrupted" });
    await until(() => only.interrupted);
    expect(projectVms()[0]!.log).toEqual(["stage", "exec", "collect", "close"]);
    expect(await readFile(join((await collected(h.share, run))!.result, "src/half.ts"), "utf8")).toBe("half\n");
    expect((await record(h.share)).completed).toEqual([]);
    expect(h.published).toEqual([]);
    const events = await history(h.owner, 0);
    expect(statesOf(events, run)).toEqual(["queued", "running", "cancelled"]);
    expect(eventTypes(events, "file")).toMatchObject([{ body: { state: "held", reason: "interrupted" } }]);
  });

  it("cannot be asked again while it is still going, and holds up nothing else", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Long job"));
    const only = await turn(0);
    await expect(accept(h.member, retry(h.member, run))).rejects.toMatchObject({ code: "stale" });
    const other = await accept(h.owner, send(h.owner, "Meanwhile"));
    (await turn(1)).finish();
    await ended(h.share, other);
    only.finish();
    await ended(h.share, run);
    await expect(accept(h.member, retry(h.member, run))).rejects.toMatchObject({ code: "stale" });
    expect(turns).toHaveLength(2);
  });

  it("happens when its author is removed, without losing the partial work", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Long job"));
    const only = await turn(0);
    await only.tool("write_file", { path: "src/half.ts", content: "half\n" });
    only.say("before");
    await until(async () => texts(await history(h.owner, 0), run) === "before");

    await removeMember(h.owner, h.member.member);
    // The removal is answered only once the work is safe and the VM gone.
    expect(projectVms()[0]!.log).toEqual(["stage", "exec", "collect", "close"]);
    only.say("after");
    expect(await ended(h.share, run)).toMatchObject({ state: "cancelled", held: "requester_removed" });
    await settle();
    expect(texts(await history(h.owner, 0), run)).toBe("before");
    expect(await readFile(join((await collected(h.share, run))!.result, "src/half.ts"), "utf8")).toBe("half\n");
    expect((await record(h.share)).completed).toEqual([]);
    expect(h.published).toEqual([]);
    await expect(accept(h.member, send(h.member, "Again"))).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("waits for the author's limit without retrying by itself, while others go on", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Costly job"));
    (await turn(0)).finish("failed", "usageLimitExceeded");
    expect(await ended(h.share, run)).toMatchObject({ state: "limited", held: "interrupted" });
    let events = await history(h.owner, 0);
    expect(eventTypes(events, "limit")).toMatchObject([{ body: { run, state: "waiting" } }]);
    expect(eventTypes(events, "error")).toEqual([]);
    expect(statesOf(events, run)).toEqual(["queued", "running", "queued"]);

    const other = await accept(h.owner, send(h.owner, "Unrelated", { chat: await chatOf(h.member, run) }));
    const second = await turn(1);
    expect(second.prompt).toContain("usage limit");
    second.finish();
    await ended(h.share, other);
    await settle();
    expect(turns).toHaveLength(2);

    await expect(accept(h.owner, retry(h.owner, run))).rejects.toMatchObject({ code: "not_allowed" });
    const again = retry(h.member, run);
    const next = await accept(h.member, again);
    expect(next).not.toBe(run);
    expect(await accept(h.member, again)).toBe(next);
    await expect(accept(h.member, retry(h.member, run))).rejects.toMatchObject({ code: "stale" });
    const third = await turn(2);
    expect(third.prompt.endsWith("Costly job")).toBe(true);
    third.finish();
    await ended(h.share, next);
    events = await history(h.owner, 0);
    expect(eventTypes(events, "limit")).toMatchObject([
      { body: { run, state: "waiting" } }, { body: { run, state: "cleared" } },
    ]);
    expect(statesOf(events, run).at(-1)).toBe("cancelled");
    expect(turns).toHaveLength(3);
  });

  it("can be given up while it waits for a limit", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Costly job"));
    (await turn(0)).finish("failed", "usageLimitExceeded");
    await ended(h.share, run);
    await accept(h.member, cancel(h.member, run));
    expect(await ended(h.share, run)).toMatchObject({ state: "cancelled" });
    expect(eventTypes(await history(h.owner, 0), "limit")).toMatchObject([
      { body: { state: "waiting" } }, { body: { state: "cleared" } },
    ]);
    expect(turns).toHaveLength(1);
  });

  it("tells an expired sign-in apart from a used-up limit", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Job"));
    (await turn(0)).finish("failed", "unauthorized");
    expect(await ended(h.share, run)).toMatchObject({ state: "failed", failure: "sign_in_required" });
    const events = await history(h.owner, 0);
    expect(eventTypes(events, "limit")).toEqual([]);
    expect(eventTypes(events, "error")).toMatchObject([{ body: { code: "sign_in_required", run } }]);
    expect((await record(h.share)).completed).toEqual([]);
  });

  it("counts work as collected when the run left a folder unreadable", async () => {
    const h = await shared();
    broken.sealed = true;
    const run = await accept(h.member, send(h.member, "Seal it"));
    (await turn(0)).finish();
    expect(await ended(h.share, run)).toMatchObject({ collected: true, held: "unsupported" });
    expect(projectVms()[0]!.closed).toBe(true);
    const kept = (await collected(h.share, run))!;
    await chmod(join(kept.result, "src"), 0o700);
    expect(await readFile(join(kept.result, "src/app.ts"), "utf8")).toBe("one\n");
  });

  it("keeps the VM open while its work cannot be collected", async () => {
    const h = await shared();
    broken.collect = true;
    const run = await accept(h.member, send(h.member, "Job"));
    const only = await turn(0);
    await only.tool("write_file", { path: "src/new.ts", content: "kept\n" });
    only.finish();
    expect(await ended(h.share, run)).toMatchObject({ state: "failed", held: "unsupported" });
    const vm = projectVms()[0]!;
    expect(vm.closed).toBe(false);
    expect(await collected(h.share, run)).toBeUndefined();
    expect((await record(h.share)).completed).toEqual([]);

    vm.failCollect = false;
    await sharing!.close();
    expect(vm.closed).toBe(true);
    openTeam(h.home);
    expect(await readFile(join((await collected(h.share, run))!.result, "src/new.ts"), "utf8")).toBe("kept\n");
    await closeTeam();
  });
});

describe("asking the author before a change", () => {
  it.each(["ask", "edits", "review"] as const)("asks the author alone in %s mode before each change", async (mode) => {
    const h = await shared();
    const author = connect(h.member);
    const other = connect(h.owner);
    const run = await accept(h.member, send(h.member, "Change it", { mode }));
    const only = await turn(0);
    const vm = projectVms()[0]!;

    const written = only.tool("write_file", { path: "src/app.ts", content: "two\n" });
    const first = await until(() => questions(author.got)[0]);
    expect(TeamResponseSchema.safeParse(first).success).toBe(true);
    expect(first.body).toEqual({
      run, permission: expect.any(String), tool: "Write", detail: '"src/app.ts"\ntwo\n',
    });
    expect(questions(other.got)).toEqual([]);
    expect(await waits(h.owner)).toEqual(["waiting"]);
    expect(JSON.stringify(eventTypes(await history(h.owner, 0), "permission"))).not.toContain("app.ts");
    expect(vm.log).toEqual(["stage"]);

    const permission = first.body.permission;
    await expect(accept(h.owner, consent(h.owner, run, permission, "allow_once")))
      .rejects.toMatchObject({ code: "not_allowed" });
    await expect(accept(h.member, consent(h.member, run, "perm-other", "allow_once")))
      .rejects.toMatchObject({ code: "stale" });
    expect(vm.log).toEqual(["stage"]);
    const yes = consent(h.member, run, permission, "allow_once");
    expect(await accept(h.member, yes)).toBe(run);
    expect(await accept(h.member, yes)).toBe(run);
    expect(await written).toMatchObject({ success: true });
    expect(await readFile(join(vm.work, "src/app.ts"), "utf8")).toBe("two\n");

    expect(await only.tool("read_file", { path: "src/app.ts" })).toMatchObject({ success: true });
    const command = only.tool("run_command", { argv: ["touch", "a b"] });
    const second = await until(() => questions(author.got)[1]);
    expect(second.body).toMatchObject({ tool: "Command", detail: '["touch","a b"]' });
    expect(second.body.permission).not.toBe(permission);
    // Allowing once says nothing about the next call.
    await expect(accept(h.member, consent(h.member, run, permission, "allow_once")))
      .rejects.toMatchObject({ code: "stale" });
    const ran = vm.log.length;
    await accept(h.member, consent(h.member, run, second.body.permission, "deny"));
    expect(await command).toMatchObject({ success: false });
    expect(vm.log).toHaveLength(ran);
    expect(questions(author.got)).toHaveLength(2);

    only.finish();
    expect(await ended(h.share, run)).toMatchObject({ state: "completed", held: null });
    expect(await waits(h.owner)).toEqual(["waiting", "resolved", "waiting", "resolved"]);
    expect((await record(h.share)).completed).toEqual([run]);
  });

  it("waits while its author is away and asks again on return, while others go on", async () => {
    const h = await shared();
    const author = connect(h.member);
    const run = await accept(h.member, send(h.member, "Change it", { mode: "ask" }));
    const only = await turn(0);
    const written = only.tool("write_file", { path: "src/app.ts", content: "two\n" });
    const { permission } = (await until(() => questions(author.got)[0])).body;
    author.link.close();

    const other = await accept(h.owner, send(h.owner, "Meanwhile"));
    (await turn(1)).finish();
    expect(await ended(h.share, other)).toMatchObject({ state: "completed" });
    expect((await runOf(h.share, run)).state).toBe("running");
    expect(projectVms()[0]!.log).toEqual(["stage"]);

    const back = connect(h.member);
    expect(questions(back.got).map((question) => question.body.permission)).toEqual([permission]);
    expect(questions(connect(h.owner).got)).toEqual([]);
    await accept(h.member, consent(h.member, run, permission, "allow_once"));
    expect(await written).toMatchObject({ success: true });
    expect(questions(connect(h.member).got)).toEqual([]);
    only.finish();
    await ended(h.share, run);
  });

  it("drops the question when its author stops the run", async () => {
    const h = await shared();
    const author = connect(h.member);
    const run = await accept(h.member, send(h.member, "Change it", { mode: "ask" }));
    const only = await turn(0);
    void only.tool("write_file", { path: "src/app.ts", content: "two\n" });
    const { permission } = (await until(() => questions(author.got)[0])).body;

    await accept(h.member, cancel(h.member, run));
    expect(await ended(h.share, run)).toMatchObject({ state: "cancelled" });
    expect(projectVms()[0]!.log).toEqual(["stage", "collect", "close"]);
    expect(await waits(h.owner)).toEqual(["waiting", "resolved"]);
    await expect(accept(h.member, consent(h.member, run, permission, "allow_once")))
      .rejects.toMatchObject({ code: "stale" });
    expect(questions(connect(h.member).got)).toEqual([]);
  });

  it("drops the question when its author is removed, keeping what was allowed before", async () => {
    const h = await shared();
    const author = connect(h.member);
    const run = await accept(h.member, send(h.member, "Change it", { mode: "ask" }));
    const only = await turn(0);
    const half = only.tool("write_file", { path: "src/half.ts", content: "half\n" });
    const first = (await until(() => questions(author.got)[0])).body.permission;
    await accept(h.member, consent(h.member, run, first, "allow_once"));
    await half;
    void only.tool("write_file", { path: "src/never.ts", content: "never\n" });
    const second = (await until(() => questions(author.got)[1])).body.permission;

    await removeMember(h.owner, h.member.member);
    expect(projectVms()[0]!.log).toEqual(["stage", "exec", "collect", "close"]);
    expect(await ended(h.share, run)).toMatchObject({ state: "cancelled", held: "requester_removed" });
    const kept = (await collected(h.share, run))!;
    expect(await readFile(join(kept.result, "src/half.ts"), "utf8")).toBe("half\n");
    await expect(stat(join(kept.result, "src/never.ts"))).rejects.toThrow();
    expect(await waits(h.owner)).toEqual(["waiting", "resolved", "waiting", "resolved"]);
    await expect(accept(h.member, consent(h.member, run, second, "allow_once")))
      .rejects.toMatchObject({ code: "not_allowed" });
  });

  it("asks when no mode was chosen, and asks again in a retry", async () => {
    const h = await shared();
    const author = connect(h.member);
    const run = await accept(h.member, send(h.member, "Change it", { mode: undefined }));
    const only = await turn(0);
    void only.tool("run_command", { argv: ["true"] });
    await until(() => questions(author.got)[0]);
    only.finish("failed", "usageLimitExceeded");
    await ended(h.share, run);

    const next = await accept(h.member, retry(h.member, run));
    void (await turn(1)).tool("run_command", { argv: ["true"] });
    expect((await until(() => questions(author.got)[1])).body.run).toBe(next);
    expect(projectVms().flatMap((vm) => vm.log)).not.toContain("exec");
    await accept(h.member, cancel(h.member, next));
    await ended(h.share, next);
  });

  it("offers plan mode no tool that changes anything", async () => {
    const h = await shared();
    const author = connect(h.member);
    const run = await accept(h.member, send(h.member, "Plan it", { mode: "plan" }));
    const only = await turn(0);
    expect(only.tools).toEqual(["read_file", "list_chats", "read_chat"]);
    expect(await only.tool("write_file", { path: "src/app.ts", content: "two\n" })).toMatchObject({ success: false });
    expect(await only.tool("run_command", { argv: ["touch", "x"] })).toMatchObject({ success: false });
    expect(projectVms()[0]!.log).toEqual(["stage"]);
    expect(await only.tool("read_file", { path: "src/app.ts" })).toMatchObject({ success: true });
    expect(questions(author.got)).toEqual([]);
    only.finish();
    expect(await ended(h.share, run)).toMatchObject({ state: "completed" });
  });

  it("applies nothing of a plan, whatever its scratch copy holds", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Plan it", { mode: "plan" }));
    const only = await turn(0);
    const vm = projectVms()[0]!;
    await writeFile(join(vm.work, "src/app.ts"), "unexpected\n");
    only.finish();
    expect(await ended(h.share, run)).toMatchObject({ state: "completed", changed: false, held: null });
    expect(vm.log).not.toContain("collect");
    expect(vm.closed).toBe(true);
    await settle();
    expect(h.published).toEqual([]);
    expect(await collected(h.share, run)).toBeUndefined();
    expect(eventTypes(await history(h.owner, 0), "file")).toEqual([]);
    expect(await readFile(join(h.repo, "src/app.ts"), "utf8")).toBe("one\n");
  });

  it("holds nothing of a plan that the daemon did not see end", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Plan it", { mode: "plan" }));
    (await turn(0)).finish();
    await ended(h.share, run);
    await sharing!.close();
    openTeam(h.home);
    await transact(h.share, (state) => {
      // As the record stood while it was still running.
      Object.assign(state.runs![0]!, {
        state: "running", reported: false, snapshot: { root: join(h.home, "gone", "tree") }, held: undefined,
      });
      state.completed.length = 0;
    });
    await closeTeam();
    sharing = createSharing(h.host);
    await sharing.open();
    expect(await ended(h.share, run)).toMatchObject({ state: "interrupted", changed: false, held: null });
    expect(eventTypes(await history((await actorFor(h.share, "host"))!, 0), "file")).toEqual([]);
  });

  it("installs the locked packages with a tool of its own, in every mode that may change", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Install"));
    const only = await turn(0);
    expect(await only.tool("install_packages", {}))
      .toMatchObject({ success: true, contentItems: [{ text: "exit 0\nadded 1 package\n" }] });
    const vm = projectVms()[0]!;
    expect(vm.log.filter((step) => step === "install")).toHaveLength(1);
    only.finish();
    await ended(h.share, run);
    const done = (await history(h.owner, 0)).flatMap((event) =>
      event.type === "chat" && event.body.of === "tool" && event.body.status === "done" ? [event.body] : []);
    expect(done).toMatchObject([{ name: "Command", detail: "npm ci\nexit 0\nadded 1 package\n" }]);
  });

  it("installs in ask mode only what its author allowed, and nothing for a plan", async () => {
    const h = await shared();
    const author = connect(h.member);
    const run = await accept(h.member, send(h.member, "Install", { mode: "ask" }));
    const only = await turn(0);
    const denied = only.tool("install_packages", {});
    const first = await until(() => questions(author.got)[0]);
    expect(first.body).toMatchObject({ tool: "Command", detail: expect.stringContaining("npm ci") });
    await accept(h.member, consent(h.member, run, first.body.permission, "deny"));
    expect(await denied).toMatchObject({ success: false });
    expect(projectVms()[0]!.log).not.toContain("install");
    const allowed = only.tool("install_packages", {});
    const second = await until(() => questions(author.got)[1]);
    await accept(h.member, consent(h.member, run, second.body.permission, "allow_once"));
    expect(await allowed).toMatchObject({ success: true });
    expect(projectVms()[0]!.log.filter((step) => step === "install")).toHaveLength(1);
    only.finish();
    await ended(h.share, run);
    author.link.close();

    const plan = await accept(h.member, send(h.member, "Plan", { mode: "plan" }));
    const planned = await turn(1);
    expect(planned.tools).not.toContain("install_packages");
    expect(await planned.tool("install_packages", {})).toMatchObject({ success: false });
    expect(projectVms()[1]!.log).not.toContain("install");
    planned.finish();
    await ended(h.share, plan);
  });

  it("stops an install that is under way when its run is stopped", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Install", { mode: "full" }));
    const only = await turn(0);
    const vm = projectVms()[0]!;
    vm.slowInstall = true;
    void only.tool("install_packages", {});
    await until(() => vm.log.includes("install"));
    await accept(h.member, cancel(h.member, run));
    expect(await ended(h.share, run)).toMatchObject({ state: "cancelled" });
    expect(vm.log).toContain("install stopped");
  });

  it("gives full mode nothing beyond the shared project", async () => {
    const h = await shared();
    const author = connect(h.member);
    const run = await accept(h.member, send(h.member, "Do it all", { mode: "full" }));
    const only = await turn(0);
    const vm = projectVms()[0]!;
    expect(only.tools)
      .toEqual(["run_command", "read_file", "write_file", "install_packages", "list_chats", "read_chat"]);
    await expect(stat(join(vm.work, ".env"))).rejects.toThrow();
    expect(await only.tool("write_file", { path: "../outside", content: "x" })).toMatchObject({ success: false });
    expect(await only.tool("write_file", { path: "src/app.ts", content: "two\n" })).toMatchObject({ success: true });
    expect(questions(author.got)).toEqual([]);
    only.finish();
    await ended(h.share, run);
    expect(await readFile(join(h.repo, "src/app.ts"), "utf8")).toBe("one\n");
  });
});

describe("saving how a run ended", () => {
  it("is done once the disk works again, without asking the provider anew", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Job"));
    const only = await turn(0);
    await only.tool("write_file", { path: "src/new.ts", content: "kept\n" });
    const journal = join(h.home, "team");
    await chmod(journal, 0o500);
    try {
      only.finish();
      await until(() => projectVms()[0]!.closed);
      await settle();
      expect(h.published).toEqual([]);
      await expect(accept(h.member, retry(h.member, run))).rejects.toThrow();
    } finally {
      await chmod(journal, 0o700);
    }

    expect(await ended(h.share, run)).toMatchObject({ state: "completed", held: null, collected: true });
    expect((await record(h.share)).completed).toEqual([run]);
    expect(statesOf(await history(h.owner, 0), run)).toEqual(["queued", "running", "completed"]);
    await until(() => h.published.length);
    expect(h.published).toHaveLength(1);
    expect(turns).toHaveLength(1);
    expect(projectVms()).toHaveLength(1);
    const kept = (await collected(h.share, run))!;
    expect(await readFile(join(kept.result, "src/new.ts"), "utf8")).toBe("kept\n");
  });

  it("is known again after the daemon dies before saving it", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Job"));
    (await turn(0)).finish();
    await ended(h.share, run);
    await sharing!.close();
    openTeam(h.home);
    // As the record stood had the end never reached it.
    await transact(h.share, (state) => {
      Object.assign(state.runs![0]!, { state: "running", reported: false, collected: false, held: undefined });
      state.completed.length = 0;
    });
    await closeTeam();
    sharing = createSharing(h.host);
    await sharing.open();
    expect(await ended(h.share, run)).toMatchObject({ state: "completed", held: null, collected: true });
    expect((await record(h.share)).completed).toEqual([run]);
    expect(statesOf(await history((await actorFor(h.share, "host"))!, 0), run))
      .toEqual(["queued", "running", "completed"]);
    expect(turns).toHaveLength(1);
  });
});

describe("putting a chat away", () => {
  it("shows what would stop and lets only the owner stop another's work", async () => {
    const h = await shared();
    const mine = await accept(h.member, send(h.member, "Member job"));
    await turn(0);
    const chat = await chatOf(h.member, mine);
    const theirs = await accept(h.owner, send(h.owner, "Owner job", { chat }));
    await turn(1);

    const asked = await archive(h.member, archiving(h.member, chat));
    expect(asked).toMatchObject({ confirmation: expect.any(String) });
    expect("runs" in asked && asked.runs.map((run) => run.run).sort()).toEqual([mine, theirs].sort());
    await expect(archive(h.member, archiving(h.member, chat, (asked as { confirmation: string }).confirmation)))
      .rejects.toMatchObject({ code: "not_allowed" });
    expect((await runOf(h.share, mine)).state).toBe("running");

    const owners = await archive(h.owner, archiving(h.owner, chat)) as { confirmation: string };
    const late = await accept(h.member, send(h.member, "One more", { chat }));
    await turn(2);
    await expect(archive(h.owner, archiving(h.owner, chat, owners.confirmation)))
      .rejects.toMatchObject({ code: "stale" });
    const again = await archive(h.owner, archiving(h.owner, chat)) as { confirmation: string };
    expect(await archive(h.owner, archiving(h.owner, chat, again.confirmation))).toEqual({ archived: true });
    for (const run of [mine, theirs, late]) {
      expect(await ended(h.share, run)).toMatchObject({ state: "cancelled", held: "interrupted" });
    }
    await expect(accept(h.member, send(h.member, "No", { chat }))).rejects.toMatchObject({ code: "not_allowed" });
    await expect(accept(h.member, retry(h.member, mine))).rejects.toMatchObject({ code: "not_allowed" });
    // Reading again must not bring it back.
    const chats = async () => (await history(h.member, 0))
      .flatMap((event) => (event.type === "chat" && event.body.of === "chat" && event.body.chat === chat
        ? [event.body.archived] : []));
    expect((await chats()).at(-1)).toBe(true);
    expect((await chats()).at(-1)).toBe(true);

    await restore(h.member, restoring(h.member, chat));
    expect((await chats()).at(-1)).toBe(false);
    const after = await accept(h.member, send(h.member, "Back", { chat }));
    (await turn(3)).finish();
    await ended(h.share, after);
  });

  it("counts the owner's own turn in a host chat as running work", async () => {
    const h = await shared({ "chat-old": {} });
    h.turning.set("chat-old", "turn-1");
    const asked = await archive(h.member, archiving(h.member, "chat-old"));
    expect(asked).toMatchObject({ runs: [{ run: expect.any(String), member: h.owner.member }] });
    await expect(archive(h.member, archiving(h.member, "chat-old", (asked as { confirmation: string }).confirmation)))
      .rejects.toMatchObject({ code: "not_allowed" });
    expect([...h.archived]).toEqual([]);
    const owners = await archive(h.owner, archiving(h.owner, "chat-old")) as { confirmation: string };
    expect(await archive(h.owner, archiving(h.owner, "chat-old", owners.confirmation))).toEqual({ archived: true });
    expect([...h.archived]).toEqual(["chat-old"]);
  });

  it("refuses a confirmation that no longer covers the owner's turn, and stops nothing", async () => {
    const h = await shared({ "chat-old": {} });
    const run = await accept(h.member, send(h.member, "Job", { chat: "chat-old" }));
    const only = await turn(0);
    h.turning.set("chat-old", "turn-1");
    const first = await archive(h.owner, archiving(h.owner, "chat-old")) as { confirmation: string };

    // Another turn takes its place just as the chat is being put away.
    h.meanwhile.archive = () => void h.turning.set("chat-old", "turn-2");
    await expect(archive(h.owner, archiving(h.owner, "chat-old", first.confirmation)))
      .rejects.toMatchObject({ code: "stale" });
    h.meanwhile.archive = () => {};
    expect([...h.archived]).toEqual([]);
    expect((await runOf(h.share, run)).state).toBe("running");
    expect(only.interrupted).toBe(false);
    await expect(archive(h.owner, archiving(h.owner, "chat-old", first.confirmation)))
      .rejects.toMatchObject({ code: "stale" });

    const second = await archive(h.owner, archiving(h.owner, "chat-old")) as { confirmation: string };
    expect(await archive(h.owner, archiving(h.owner, "chat-old", second.confirmation))).toEqual({ archived: true });
    expect(await ended(h.share, run)).toMatchObject({ state: "cancelled" });
  });

  it("stops no turn of the owner's that started after the chat was looked at", async () => {
    const h = await shared({ "chat-old": {} });
    h.meanwhile.archive = () => void h.turning.set("chat-old", "turn-1");
    await expect(archive(h.member, archiving(h.member, "chat-old"))).rejects.toMatchObject({ code: "stale" });
    expect([...h.archived]).toEqual([]);
  });

  it("needs no confirmation when nothing would stop, and reaches the host's own chat", async () => {
    const h = await shared({ "chat-old": {} });
    expect(await archive(h.member, archiving(h.member, "chat-old"))).toEqual({ archived: true });
    expect([...h.archived]).toEqual(["chat-old"]);
    await restore(h.member, restoring(h.member, "chat-old"));
    expect([...h.archived]).toEqual([]);
  });
});

describe("following a shared chat", () => {
  it("sends each member what they may still see, and only what they missed", async () => {
    const h = await shared();
    const seen: Message_[] = [];
    const mine: Message_[] = [];
    const before = (await history(h.member, 0)).at(-1)!.seq;
    const link = watch(h.member, (message) => mine.push(message));
    const other = watch(h.owner, (message) => seen.push(message));

    const run = await accept(h.member, send(h.member, "Job"));
    const only = await turn(0);
    const chat = await chatOf(h.member, run);
    link.typing("ws-1", chat, true);
    expect(seen.at(-1)).toMatchObject({ type: "typing", body: { member: h.member.member, active: true } });
    expect(mine.filter((message) => message.type === "typing")).toEqual([]);
    link.close();
    expect(seen.at(-1)).toMatchObject({ type: "typing", body: { active: false } });
    // A closed connection ends the typing, not the run.
    only.finish();
    await ended(h.share, run);

    const missed = await replay(h.member, before);
    expect(missed[0]!.seq).toBe(before + 1);
    expect(statesOf(missed, run)).toEqual(["queued", "running", "completed"]);
    expect(seen.filter((message) => message.type !== "typing")).toEqual(missed);
    expect(JSON.stringify(missed)).not.toContain('"typing"');
    expect(await replay(h.member, missed.at(-1)!.seq)).toEqual([]);

    const after: Message_[] = [];
    watch(h.member, (message) => after.push(message));
    await removeMember(h.owner, h.member.member);
    const next = await accept(h.owner, send(h.owner, "Private now"));
    (await turn(1)).finish();
    await ended(h.share, next);
    expect(after).toEqual([]);
    await expect(replay(h.member, 0)).rejects.toMatchObject({ code: "not_allowed" });
    expect(() => watch(h.member, () => {})).toThrow("not_allowed");
    other.close();
  });
});

describe("the host stopping", () => {
  it("answers a waiting question as it stops, and keeps the run from asking again", async () => {
    const h = await shared();
    const author = connect(h.member);
    const run = await accept(h.member, send(h.member, "Change it", { mode: "ask" }));
    const only = await turn(0);
    void only.tool("write_file", { path: "src/app.ts", content: "two\n" });
    await until(() => questions(author.got)[0]);
    await sharing!.close();
    openTeam(h.home);
    expect(await runOf(h.share, run)).toMatchObject({ state: "interrupted" });
    await closeTeam();
    sharing = createSharing(h.host);
    await sharing.open();
    const owner = (await actorFor(h.share, "host"))!;
    expect(await waits(owner)).toEqual(["waiting", "resolved"]);
    expect(questions(connect((await actorFor(h.share, "device-b"))!).got)).toEqual([]);
    expect(turns).toHaveLength(1);
  });

  it("does not take a run that is just starting for one left behind", async () => {
    const h = await shared();
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    let appends = 0;
    // A coordinator of its own, whose first write of history takes its time.
    const own = createTurns({
      read: async () => [],
      append: async () => { if (++appends === 1) await slow; },
      upload: async () => undefined,
      hold: async () => { throw new Error("no files here"); },
      knows: () => false,
      turn: () => undefined,
      ask: () => () => {},
      setArchived: async () => true,
    });
    const starting = own.accept(h.member, send(h.member, "Job"));
    await until(() => appends);
    const recovering = own.recover(h.share);
    await settle();
    expect((await record(h.share)).runs).toMatchObject([{ state: "queued" }]);
    release();
    const run = await starting;
    await recovering;
    (await turn(0)).finish();
    expect(await ended(h.share, run)).toMatchObject({ state: "completed" });
    await own.close();
  });

  it("stops its runs as interrupted and never runs one again by itself", async () => {
    const h = await shared();
    const request = send(h.member, "Long job");
    const run = await accept(h.member, request);
    const only = await turn(0);
    await only.tool("write_file", { path: "src/half.ts", content: "half\n" });
    await sharing!.close();
    expect(projectVms()[0]!.log).toEqual(["stage", "exec", "collect", "close"]);
    await expect(accept(h.member, send(h.member, "Late"))).rejects.toMatchObject({ code: "unavailable" });

    openTeam(h.home);
    expect(await runOf(h.share, run)).toMatchObject({ state: "interrupted", held: "interrupted" });
    // As if the daemon had died after collecting, before it could record that.
    await transact(h.share, (state) =>
      Object.assign(state.runs![0]!, { state: "running", reported: false, collected: false }));
    await closeTeam();
    const vmsBefore = vms.length;
    sharing = createSharing(h.host);
    await sharing.open();
    expect(await ended(h.share, run)).toMatchObject({ state: "interrupted" });
    const events = await history((await actorFor(h.share, "host"))!, 0);
    expect(statesOf(events, run).at(-1)).toBe("interrupted");
    expect(await readFile(join((await collected(h.share, run))!.result, "src/half.ts"), "utf8")).toBe("half\n");
    // The client that never heard back asks again, and is told of the same run.
    expect(await accept((await actorFor(h.share, "device-b"))!, request)).toBe(run);
    await settle();
    expect(turns).toHaveLength(1);
    expect(vms).toHaveLength(vmsBefore);
  });
});

describe("an archive or restore that is sent again", () => {
  it("does not undo what was decided since, however late it arrives", async () => {
    const h = await shared({ "chat-old": {} });
    const away = archiving(h.member, "chat-old");
    const back = restoring(h.member, "chat-old");
    expect(await archive(h.member, away)).toEqual({ archived: true });
    await restore(h.member, back);
    // The answer to the first was lost, so it is sent again, also after a restart.
    expect(await archive(h.member, away)).toEqual({ archived: true });
    await sharing!.close();
    sharing = createSharing(h.host);
    await sharing.open();
    const member = (await actorFor(h.share, "device-b"))!;
    expect(await archive(member, away)).toEqual({ archived: true });
    expect([...h.archived]).toEqual([]);

    await archive(member, archiving(member, "chat-old"));
    await restore(member, back);
    expect([...h.archived]).toEqual(["chat-old"]);
    expect(eventTypes(await history(member, 0), "chat").flatMap((event) => {
      const body = event.body as { of: string; archived?: boolean };
      return body.of === "chat" ? [body.archived] : [];
    }).filter((archived, at, all) => archived !== all[at - 1])).toEqual([false, true, false, true]);
  });

  it("is given the list it was given before, and nothing under another meaning", async () => {
    const h = await shared();
    const run = await accept(h.member, send(h.member, "Job"));
    await turn(0);
    const chat = await chatOf(h.member, run);
    const asking = archiving(h.member, chat);
    const first = await archive(h.member, asking) as { confirmation: string };
    const later = await accept(h.member, send(h.member, "More", { chat }));
    await turn(1);

    expect(await archive(h.member, asking)).toEqual(first);
    await expect(archive(h.member, { ...asking, body: { ...asking.body, confirmation: first.confirmation } }))
      .rejects.toMatchObject({ code: "invalid" });
    await expect(restore(h.member, { ...restoring(h.member, chat), request: asking.request }))
      .rejects.toMatchObject({ code: "invalid" });
    for (const id of [run, later]) expect((await runOf(h.share, id)).state).toBe("running");

    const again = await archive(h.member, archiving(h.member, chat)) as { confirmation: string };
    const confirmed = archiving(h.member, chat, again.confirmation);
    expect(await archive(h.member, confirmed)).toEqual({ archived: true });
    await restore(h.member, restoring(h.member, chat));
    const fresh = await accept(h.member, send(h.member, "Back", { chat }));
    await turn(2);
    // The same confirmation again stops nothing that was started since.
    expect(await archive(h.member, confirmed)).toEqual({ archived: true });
    expect((await runOf(h.share, fresh)).state).toBe("running");
  });
});

/** A run whose author has used up their limit, as far as the history says so. */
async function limited(h: Awaited<ReturnType<typeof shared>>, at = 0) {
  const run = await accept(h.member, send(h.member, "Costly job"));
  (await turn(at)).finish("failed", "usageLimitExceeded");
  await until(async () => eventTypes(await history(h.owner, 0), "limit")
    .some((event) => (event.body as { run: string }).run === run));
  return run;
}

/** What became of a limited run, from the record and from what members read. */
async function lapsed(share: string, run: string) {
  const owner = (await actorFor(share, "host"))!;
  const events = await history(owner, 0);
  return {
    state: (await runOf(share, run)).state,
    limit: eventTypes(events, "limit").map((event) => (event.body as { state: string }).state),
    states: statesOf(events, run),
  };
}
const givenUp = {
  state: "cancelled", limit: ["waiting", "cleared"], states: ["queued", "running", "queued", "cancelled"],
};

describe("a run waiting for the limit of a member who is gone", () => {
  it("is given up with the removal, even one made as the wait is recorded", async () => {
    const h = await shared();
    const run = await limited(h);
    const chat = await chatOf(h.member, run);
    await removeMember(h.owner, h.member.member);
    expect(await lapsed(h.share, run)).toEqual(givenUp);
    // Nobody is left to wait for, so nobody has to confirm anything.
    expect(await archive(h.owner, archiving(h.owner, chat))).toEqual({ archived: true });

    await sharing!.close();
    sharing = createSharing(h.host);
    await sharing.open();
    expect(await lapsed(h.share, run)).toEqual(givenUp);
  });

  it("is given up when its author leaves after a restart", async () => {
    const h = await shared();
    const run = await limited(h);
    await sharing!.close();
    sharing = createSharing(h.host);
    await sharing.open();
    expect((await runOf(h.share, run)).state).toBe("limited");
    await leave((await actorFor(h.share, "device-b"))!);
    expect(await lapsed(h.share, run)).toEqual(givenUp);
  });

  it("is given up at the next start when the daemon died before doing it", async () => {
    const h = await shared();
    const run = await limited(h);
    await sharing!.close();
    openTeam(h.home);
    await transact(h.share, (state) => {
      const member = state.members.find((m) => m.id === h.member.member)!;
      Object.assign(member, { state: "removed", epoch: member.epoch + 1, cleanup: true });
    });
    await closeTeam();
    sharing = createSharing(h.host);
    await sharing.open();
    expect(await lapsed(h.share, run)).toEqual(givenUp);
  });
});

describe("what only one person is told", () => {
  /** What a new connection of this actor is told of one kind. */
  function hears(actor: Actor, type: TeamResponse["type"]) {
    const heard: TeamResponse[] = [];
    const connection = watch(actor, (message) => {
      // A kept event of the same name has a number; what is private has none.
      if (message.type === type && !("seq" in message)) heard.push(message as TeamResponse);
    });
    return { heard, close: () => connection.close() };
  }
  const once = (actor: Actor, type: TeamResponse["type"]) => {
    const connection = hears(actor, type);
    connection.close();
    return connection.heard;
  };
  /** A command in the project VM asks for an address, over the guest's only way out. */
  function reach(vm: FakeVm, authority: string, id = 1) {
    const token = vm.egress.grant({ kind: "command" });
    const auth = Buffer.from("run:" + token).toString("base64");
    vm.egress.receive({ t: "open", id });
    vm.egress.receive({
      t: "data", id,
      data: Buffer.from(`CONNECT ${authority} HTTP/1.1\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`)
        .toString("base64"),
    });
  }

  it("asks the owner alone about an address a run was refused, until it is approved", async () => {
    const h = await shared();
    const owner = hears(h.owner, "origin");
    const member = hears(h.member, "origin");
    const run = await accept(h.member, send(h.member, "Fetch something"));
    const only = await turn(0);
    reach(projectVms()[0]!, "api.example.com:443");
    await until(() => owner.heard[0]);
    expect(owner.heard[0]).toMatchObject({
      type: "origin", body: { origin: "https://api.example.com", run, member: h.member.member, policy: 0 },
    });
    expect(TeamResponseSchema.safeParse(owner.heard[0]).success).toBe(true);
    only.finish();
    await ended(h.share, run);
    // A connection that comes later still hears it.
    expect(once(h.owner, "origin")).toHaveLength(1);
    expect(member.heard).toEqual([]);
    expect(once(h.member, "origin")).toEqual([]);

    await allowDestination(h.share, "https://api.example.com", true);
    expect(once(h.owner, "origin")).toEqual([]);
    // Approval starts nothing by itself.
    await settle();
    expect(turns).toHaveLength(1);
    owner.close();
    member.close();
  });

  it("lets the owner alone deny a waiting destination, which approves nothing and frees its place", async () => {
    const h = await shared();
    const owner = hears(h.owner, "origin");
    const run = await accept(h.member, send(h.member, "Fetch a lot"));
    const only = await turn(0);
    const vm = projectVms()[0]!;
    let asked = 0;
    const want = (name: string) => reach(vm, name + ".example.com:443", ++asked);
    for (let at = 0; at < 20; at++) want("h" + at);
    await until(() => owner.heard.length === 20);
    want("later");
    await settle();
    expect(owner.heard).toHaveLength(20);

    const desk = ownerDesk({ requests: join(h.home, "starts.json") } as OwnerHost);
    let denials = 0;
    const denial = (origin: string, policy = 0): TeamRequest => ({
      version: 1, share: h.share, request: "deny-" + ++denials, action: "grantOrigin",
      body: { op: "dismiss", origin, policy },
    });
    const answer = async (request: TeamRequest) => (await desk.request(request)).at(-1);
    const origin = "https://h0.example.com";
    expect(() => teamRequest(h.member, denial(origin))).toThrow(expect.objectContaining({ code: "not_allowed" }));
    expect(await answer(denial(origin, 1))).toMatchObject({ type: "error", body: { code: "stale" } });
    expect(await answer(denial("https://never.example.com")))
      .toMatchObject({ type: "error", body: { code: "stale" } });
    expect(once(h.owner, "origin")).toHaveLength(20);

    const first = denial(origin);
    expect(await answer(first)).toMatchObject({ type: "accepted" });
    expect(once(h.owner, "origin")).toHaveLength(19);
    expect(allowedDestinations(h.share)).toEqual([]);
    want("later");
    await until(() => owner.heard.length === 21);
    expect(owner.heard[20]).toMatchObject({ body: { origin: "https://later.example.com", run } });

    // The same request again changes nothing; the address can be asked for again and denied again.
    expect(await answer(denial("https://h1.example.com"))).toMatchObject({ type: "accepted" });
    want("h0");
    await until(() => owner.heard.length === 22);
    expect(await answer(first)).toMatchObject({ type: "accepted" });
    expect(once(h.owner, "origin")).toHaveLength(20);
    expect(await answer(denial(origin))).toMatchObject({ type: "accepted" });
    expect(once(h.owner, "origin")).toHaveLength(19);
    expect(allowedDestinations(h.share)).toEqual([]);
    only.finish();
    await ended(h.share, run);
    owner.close();
  });

  it("tells the author alone what a waiting run waits for, also after a restart, and until it ends", async () => {
    const h = await shared();
    const author = hears(h.member, "limit");
    const run = await accept(h.member, send(h.member, "Costly job"));
    (await turn(0)).finish("failed", "usageLimitExceeded");
    await ended(h.share, run);
    await until(() => author.heard[0]);
    const told = { type: "limit", body: { run, provider: "codex", resumeAt: null } };
    expect(author.heard).toMatchObject([told]);
    expect(TeamResponseSchema.safeParse(author.heard[0]).success).toBe(true);
    expect(once(h.owner, "limit")).toEqual([]);
    expect(once(h.member, "limit")).toMatchObject([told]);

    author.close();
    await sharing!.close();
    sharing = createSharing(h.host);
    await sharing.open();
    expect(once(h.member, "limit")).toMatchObject([told]);

    await accept(h.member, cancel(h.member, run));
    expect(once(h.member, "limit")).toEqual([]);
    await settle();
    expect(turns).toHaveLength(1);
  });
});

/** A coordinator of its own over the same share, whose history writes can be refused. */
function refusing(h: Awaited<ReturnType<typeof shared>>) {
  const log = {
    events: [] as TeamEvent[],
    asked: [] as TeamResponse[],
    /** "lost": refused. "unheard": written, and then said to have failed. */
    fault: (_entry: { type: string; body: unknown }): "lost" | "unheard" | undefined => undefined,
  };
  const host: TurnsHost = {
    read: async () => log.events,
    append: async (share, request, entries, allow) => {
      const fault = entries.map((entry) => log.fault(entry)).find(Boolean);
      if (fault === "lost") throw new Error("No room");
      if (allow && !allow()) return;
      log.events = follow(share, log.events, entries, request);
      if (fault) throw new Error("The write was not confirmed");
    },
    upload: async () => undefined,
    hold: async () => { throw new Error("no files here"); },
    knows: () => false,
    turn: () => undefined,
    setArchived: async () => true,
    ask: (_share, _member, response) => (log.asked.push(response), () => {}),
    // A run that is applied gives up its kept work, which these tests go on to read.
    publish: h.host.publish,
  };
  return { log, host, own: createTurns(host) };
}
/** Refuses the first write of an entry that `matches`. */
const once = (how: "lost" | "unheard", matches: (type: string, body: any) => boolean) => {
  let done = false;
  return (entry: { type: string; body: unknown }) => {
    if (done || !matches(entry.type, entry.body)) return undefined;
    done = true;
    return how;
  };
};
const count = (events: TeamEvent[], type: string, state: string) =>
  events.filter((event) => event.type === type && (event.body as { state?: string }).state === state).length;

describe("a decision the history could not be told at once", () => {
  for (const how of ["lost", "unheard"] as const) {
    it(`runs what was approved and tells it once, when the write was ${how}`, async () => {
      const h = await shared();
      const { log, own } = refusing(h);
      const run = await own.accept(h.member, send(h.member, "Change it", { mode: "ask" }));
      const only = await turn(0);
      const written = only.tool("write_file", { path: "src/app.ts", content: "two\n" });
      const question = await until(() => questions(log.asked)[0]);
      const { permission } = question.body as { permission: string };
      log.fault = once(how, (type, body) => type === "permission" && body.state === "resolved");
      const approval = consent(h.member, run, permission, "allow_once");

      expect(await own.accept(h.member, approval)).toBe(run);
      await written;
      expect(await own.accept(h.member, approval)).toBe(run);
      await until(() => count(log.events, "permission", "resolved"));
      only.finish();
      await ended(h.share, run);
      await own.close();
      expect(count(log.events, "permission", "resolved")).toBe(1);
      expect(await readFile(join((await collected(h.share, run))!.result, "src/app.ts"), "utf8")).toBe("two\n");
    });

    it(`tells the end of a given-up wait once, also after a restart, when the write was ${how}`, async () => {
      const h = await shared();
      const { log, host, own } = refusing(h);
      const run = await own.accept(h.member, send(h.member, "Costly job"));
      (await turn(0)).finish("failed", "usageLimitExceeded");
      await ended(h.share, run);
      const refused = once(how, (type, body) => type === "limit" && body.state === "cleared");
      let broken = true;
      // A lost write stays lost until the next daemon; an unheard one is there already.
      log.fault = (entry) => how === "unheard" ? refused(entry)
        : broken && entry.type === "limit" ? "lost" : undefined;
      const giving = cancel(h.member, run);
      expect(await own.accept(h.member, giving)).toBe(run);
      await own.close();
      broken = false;

      const next = createTurns(host);
      await next.recover(h.share);
      expect(await next.accept(h.member, giving)).toBe(run);
      await next.close();
      expect(count(log.events, "limit", "cleared")).toBe(1);
      expect(statesOf(log.events, run)).toEqual(["queued", "running", "queued", "cancelled"]);
    });
  }

  it("tries the history again by itself", async () => {
    const h = await shared();
    const { log, own } = refusing(h);
    const run = await own.accept(h.member, send(h.member, "Costly job"));
    (await turn(0)).finish("failed", "usageLimitExceeded");
    await ended(h.share, run);
    log.fault = once("lost", (type) => type === "limit");
    await own.accept(h.member, cancel(h.member, run));
    expect(count(log.events, "limit", "cleared")).toBe(0);
    await until(() => count(log.events, "limit", "cleared"));
    await own.close();
  });
});

describe("reading a long chat from a run", () => {
  it("can be read whole, page by page, also through one entry longer than a page", async () => {
    const h = await shared();
    const long = Array.from({ length: 60_000 }, (_, at) => `${at}"\n`).join("") + "\u{1F600}".repeat(1_000);
    const first = await accept(h.member, send(h.member, "Say a lot"));
    const teller = await turn(0);
    teller.say(long);
    teller.finish();
    await ended(h.share, first);
    const chat = await chatOf(h.member, first);
    const second = await accept(h.owner, send(h.owner, "Read it", { chat }));
    const reader = await turn(1);

    const items: { of: string; role?: string; run?: string; text?: string }[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const reply = await reader.tool("read_chat", { chat, ...(cursor ? { cursor } : {}) });
      const answer: string = reply.contentItems[0].text;
      expect(answer.length).toBeLessThanOrEqual(256 * 1024);
      const found = JSON.parse(answer) as { items: typeof items; next: string | null };
      items.unshift(...found.items);
      if (!found.next) break;
      cursor = found.next;
    }
    const told = items.filter((item) => item.run === first && (item.of === "delta" || item.role === "assistant"));
    expect(told.map((item) => item.text).join("") === long).toBe(true);
    expect(told.every((item) => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(item.text!))).toBe(true);
    expect(items.filter((item) => item.role === "user" && item.run === first)).toHaveLength(1);
    reader.finish();
    await ended(h.share, second);
  });
});

it("refuses a team run before the host grants AI access", async () => {
  const h = await shared();
  const link = await createInvite(h.owner);
  await enroll(h.share, link.invite, "reader", "Reader", link.secret);
  await approveInvite(h.owner, link.invite, "reader");
  const reader = (await actorFor(h.share, "reader"))!;
  await expect(accept(reader, send(reader, "Run"))).rejects.toMatchObject({ code: "not_allowed" });
  expect((await record(h.share)).runs ?? []).toHaveLength(0);
});

it("stops host usage on AI withdrawal while keeping chat access", async () => {
  const h = await shared();
  const id = await accept(h.member, send(h.member, "Start"));
  await turn(0);
  await setRunAccess(h.owner, h.member, false);
  expect(await ended(h.share, id)).toMatchObject({ state: "cancelled" });
  await expect(accept(h.member, retry(h.member, id))).rejects.toMatchObject({code: "not_allowed"});
  expect((await history(h.member, 0)).length).toBeGreaterThan(0);
});

it("uses the approved model and effort again on retry", async () => {
  const choices: unknown[] = [];
  const h = await shared({}, {
    catalogs: async () => [{ provider: "codex", enabled: true, available: true, binaryPath: null,
      discoveredAt: NOW, accessModes: ["auto"], models: [{ id: "small", provider: "codex", label: "Small",
        supportsReasoningEffort: true, isDefault: true, reasoningLevels: ["low"] }] }],
    providers: { codex: async function* (_guest, _who, _prompt, _signal, options) {
      choices.push([options?.model, options?.reasoningEffort]);
      if (choices.length === 1) throw new ProviderRunError("usage_limit");
      yield "Done";
    } },
  });
  const run = await accept(h.member, send(h.member, "First", {model: "small", reasoningEffort: "low"}));
  await ended(h.share, run);
  await ended(h.share, await accept(h.member, retry(h.member, run)));
  expect(choices).toEqual([["small", "low"], ["small", "low"]]);
});

it.each(["limit", "disconnect"])("uses the host CLI and only retries definite refusals: %s", async (scenario) => {
  const {hostRuntime} = await import("./host-ai.js");
  const picked: string[] = [];
  const fake = `
    const send = value => console.log(JSON.stringify(value));
    require("node:readline").createInterface({input:process.stdin}).on("line", line=>{
      const {id,method,params} = JSON.parse(line);
      const reply = result => send({id,result});
      if (!id) return;
      if (method === "account/read") return reply({account:{type:"chatgpt"}});
      if (method === "thread/start") return reply({thread:{id:"t"},isolatedDynamicTools:params.isolatedDynamicTools,
        instructionSources:params.model==="selected"?[]:["bad"]});
      if (method === "turn/start") {
        reply({turn:{id:"r"}});
        const emit = (method,rest) => send({method,params:{threadId:"t",...rest}});
        if(process.env.SCENARIO==="disconnect") process.exit(0);
        if(process.env.SLOT==="first") return emit("turn/completed",{turn:{status:"failed",error:{codexErrorInfo:"usageLimitExceeded"}}});
        emit("item/agentMessage/delta",{delta:"effort:"+params.effort});
        return emit("turn/completed",{turn:{status:"completed"}});
      }
      if(method.startsWith("account/login")) process.exit(1);
      reply({});
    });
  `;
  const runtime = hostRuntime({
    pool: () => ({
      accounts: ["second", "first"].map(id => ({ id, provider: "codex", label: id, kind: "isolated",
        enabled: true, status: "ready", cooldownUntil: null, lastError: null, accountHint: null, createdAt: NOW, updatedAt: NOW })),
      policy: {autoFallbackEnabled: true, waitOnAllExhaustedEnabled: true, prioritizeEarliestWeeklyReset: false}, workspaceOrders: {project:["first","second"]},
    }),
    discover: async () => ({provider:"codex", enabled:true,available:true,binaryPath:null, discoveredAt: NOW,
      accessModes:["auto"], models:[{provider:"codex",id:"selected",label:"Selected",isDefault:true,
        supportsReasoningEffort:true,reasoningLevels:["high"]}]}),
    launch: async id => {
      picked.push(id);
      return {provider:"codex", accountId:id, command:process.execPath,args:["-e",fake,"--"],
        env:{SLOT:id, SCENARIO:scenario},supportsAppendSystemPrompt:true,systemPromptDelivery:"developer_instructions"};
    },
  }, () => "project");
  const h = await shared({}, runtime);
  await revokeLogin({share:h.share,member:h.member.member,provider:"codex"});
  const run = await accept(h.member, send(h.member, "Try", {model:"selected", reasoningEffort:"high"}));
  if (scenario === "disconnect") {
    expect(await ended(h.share,run)).toMatchObject({state:"failed"});
    expect(picked).toEqual(["first"]);
    return;
  }
  expect(await ended(h.share,run)).toMatchObject({state:"completed"});
  expect(picked).toEqual(["first","second"]);
  expect(texts(await history(h.member,0),run)).toContain("effort:high");
});

it("interrupts a stalled provider even when the host cannot save the withdrawal", async () => {
  const h = await shared();
  const id = await accept(h.member, send(h.member, "Run"));
  const pending = await turn(0);
  const directory = join(h.home, "team");
  await chmod(directory, 0o500);
  try {
    await expect(setRunAccess(h.owner, h.member, false)).rejects.toMatchObject({code:"failed"});
    expect(pending.interrupted).toBe(true);
  } finally {
    await chmod(directory, 0o700);
    pending.finish();
  }
  expect(await ended(h.share, id)).toMatchObject({state:"cancelled"});
});
