/**
 * One host and two members, from sharing to the end of sharing. The daemon, its
 * storage, the team journal, sharing, turns, publication and the personal relay
 * are the real ones. Three things are stand-ins: the Linux VM of a project, the
 * host's provider CLI and accounts (no VM, account or provider is used), and the
 * byte channel to each member (no WebRTC; the desktop tests cover the real peer
 * handshake).
 */
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  TeamResponseSchema, TeamEventSchema, parsePairingUri, type Actor, type TeamProviderCatalog,
} from "@gomsoon/protocol";
import {
  openClientSecureChannel, startRelay, type SecureChannel, type Transport, type TransportMessage,
} from "@gomsoon/relay";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { startDaemon, type RunningDaemon } from "../index.js";
import { refuseSignals } from "../test-support.js";
import { Egress } from "./egress.js";
import { dispatch } from "./channel.js";
import { enroll } from "./enrollment.js";
import { resultWriter, sourceFrames } from "./guest-files.js";
import { AttachmentStore } from "../attachments/store.js";
import { CodexRpc } from "./codex-rpc.js";
import type { CliEvents, CommandIo } from "./guest.js";
import { hostProvider } from "./provider.js";
import { actorFor } from "./roster.js";
import * as wire from "./wire.js";
import { PART_BYTES } from "./download.js";
import { teamPipe, type Frames } from "./wire.js";

const host = vi.hoisted(() => ({
  openGuest: undefined as unknown as () => Promise<unknown>,
  runtime: undefined as unknown as () => unknown,
}));
vi.mock("./host-ai.js", async (original) => ({
  ...await original<typeof import("./host-ai.js")>(),
  hostRuntime: () => host.runtime(),
}));
vi.mock("./guest.js", () => ({
  openGuest: () => host.openGuest(),
  startCli: async (guest: { attach(events: CliEvents): unknown }, events: CliEvents) => guest.attach(events),
  guestEgress: (guest: { egress: Egress }) => guest.egress,
}));
// Nothing but git may be started, and nothing may be signalled.
const refused = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const refuse = (command: string) => {
    refused.push(command);
    throw Object.assign(new Error("Nothing is started here"), { code: "ENOENT" });
  };
  return {
    ...real,
    spawn: refuse,
    fork: refuse,
    exec: refuse,
    execFile: (command: string, ...rest: unknown[]) =>
      command === "git" ? (real.execFile as (...args: unknown[]) => unknown)(command, ...rest) : refuse(command),
  };
});

type Json = Record<string, any>;

/** One turn the fake CLI was asked for. */
interface Turn {
  prompt: string;
  write(path: string, content: string): Promise<unknown>;
  finish(text: string): void;
}
const turns: Turn[] = [];
let works = "";
let made = 0;

class FakeVm {
  readonly egress = new Egress(async () => {});
  private events?: CliEvents;
  private sources: string[] = [];
  private closed = false;
  private readonly answers = new Map<string, (result: unknown) => void>();
  constructor(readonly work: string) {}
  async stage(root: string) {
    this.sources.push(root);
    await cp(root, this.work, { recursive: true, verbatimSymlinks: true });
  }
  async exec(argv: string[], io?: CommandIo) {
    if (argv[0] !== "node") return 0;
    // The name follows "--", where Node takes nothing for an option of its own.
    const path = join(this.work, argv[argv[3] === "--" ? 4 : 3]!);
    if (io?.input) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, io.input);
    } else io?.output?.(await readFile(path));
    return 0;
  }
  async collect(into: string) {
    const writer = await resultWriter(into, ...this.sources);
    for await (const frame of await sourceFrames(this.work)) await writer.add(frame);
    await writer.finish();
    return writer.links;
  }
  async close() {
    this.closed = true;
    this.egress.close();
    this.events?.end();
  }
  attach(events: CliEvents) {
    this.events = events;
    return { write: async (text: string) => { for (const row of text.trim().split("\n")) this.take(JSON.parse(row)); } };
  }
  private emit(message: object) {
    if (!this.closed) this.events!.data(JSON.stringify(message) + "\n");
  }
  private take(message: Json) {
    if (message.method === undefined) return this.answers.get(String(message.id))?.(message.result);
    if (message.id === undefined) return;
    const reply = (result: unknown) => queueMicrotask(() => this.emit({ id: message.id, result }));
    if (message.method === "thread/start") {
      return reply({ isolatedDynamicTools: true, instructionSources: [], thread: { id: "thread-" + ++made } });
    }
    if (message.method !== "turn/start") return reply({});
    const threadId: string = message.params.threadId;
    const notify = (method: string, params: object) => this.emit({ method, params: { threadId, ...params } });
    let asked = 0;
    turns.push({
      prompt: message.params.input[0].text,
      write: (path, content) => new Promise((resolve) => {
        const id = `call-${threadId}-${++asked}`;
        this.answers.set(id, resolve);
        this.emit({ id, method: "item/tool/call", params: { threadId, tool: "write_file", arguments: { path, content } } });
      }),
      finish: (text) => {
        notify("item/agentMessage/delta", { delta: text });
        notify("turn/completed", { turn: { status: "completed", error: null } });
      },
    });
    reply({ turn: { id: "turn-" + threadId } });
  }
}

const catalog: TeamProviderCatalog = {
  provider: "codex", enabled: true, available: true, binaryPath: null, discoveredAt: "2026-01-02T03:04:05.000Z",
  models: [{
    provider: "codex", id: "model-1", label: "Model 1", isDefault: true, supportsReasoningEffort: false,
    reasoningLevels: [],
  }],
  accessModes: ["full", "auto", "review", "edits", "ask", "plan"],
};

/** The host's AI: the real run of one request, against a CLI that is only the protocol above. */
const fakeHostRuntime = () => ({
  catalogs: async () => [catalog],
  providers: {
    codex: hostProvider(async function* (_share, _options, run) {
      let io: { write(text: string): Promise<void> } | undefined;
      const rpc = new CodexRpc((text) => io!.write(text));
      io = new FakeVm("").attach({ data: (text) => rpc.receive(text), end: () => rpc.end() });
      yield* run(rpc);
    }),
  },
});

async function until<T>(probe: () => T | Promise<T>, what = "the expected state"): Promise<NonNullable<T>> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Two ends of an in-process channel. Closing either stops both. */
function wires(): { near: Frames; far: Frames; open: () => boolean; parts: () => number } {
  let open = true;
  /** How many frames of file bytes the host's end has sent. */
  let parts = 0;
  const listeners: ((data: Uint8Array) => void)[] = [() => {}, () => {}];
  const end = (own: number): Frames => ({
    send: (data) => {
      const copy = new Uint8Array(data);
      if (own === 0 && copy[0] === 0) parts++;
      setImmediate(() => { if (open) listeners[1 - own]!(copy); });
    },
    close: () => { open = false; },
    onFrame: (fn) => { listeners[own] = fn; },
  });
  return { near: end(0), far: end(1), open: () => open, parts: () => parts };
}

/** A member's side of one connection. */
function connect(daemon: RunningDaemon, actor: Actor, { holding = false } = {}) {
  const channel = wires();
  const messages: Json[] = [];
  const files = new Map<string, Uint8Array[]>();
  /** Parts and messages not yet acknowledged, when the test is holding them back. */
  const unacknowledged: (() => void)[] = [];
  let holdMessages = false;
  const pipe = teamPipe(channel.far, {
    message: (value) => {
      messages.push(value as Json);
      return holdMessages ? new Promise<void>((resolve) => unacknowledged.push(resolve)) : undefined;
    },
    chunk: (transfer, bytes) => {
      files.set(transfer, [...(files.get(transfer) ?? []), bytes.slice()]);
      return holding ? new Promise<void>((resolve) => unacknowledged.push(resolve)) : undefined;
    },
  });
  const close = daemon.team.serve(actor, channel.near);
  let requests = 0;
  const answers = (request: string) => messages.filter((m) => m.request === request && m.seq === undefined);
  const send = (action: string, body: Json, request: string) =>
    pipe.send({ version: 1, share: actor.share, request, action, body });
  return {
    actor,
    messages,
    files,
    open: channel.open,
    parts: channel.parts,
    unacknowledged,
    hold: (messagesToo: boolean) => { holdMessages = messagesToo; },
    close,
    send,
    events: () => messages.filter((m) => m.seq !== undefined),
    /** Sends one request and returns the first private answer to it. */
    async ask(action: string, body: Json, request = `${actor.member}-${++requests}`): Promise<Json> {
      const before = answers(request).length;
      await send(action, body, request);
      return until(() => answers(request)[before], action);
    },
    answers,
  };
}

/** A phone paired over the personal relay, which the team must leave alone. */
async function phone(relayUrl: string, routeId: string, daemonPublicKey: string) {
  const url = new URL(relayUrl);
  url.searchParams.set("route", routeId);
  url.searchParams.set("role", "client");
  const socket = new WebSocket(url.toString());
  await new Promise<void>((resolve, reject) => socket.once("open", () => resolve()).once("error", reject));
  const transport: Transport = {
    send: (data) => socket.send(typeof data === "string" ? data : Buffer.from(data as Uint8Array)),
    close: (code, reason) => socket.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  socket.on("message", (raw, binary) => transport.onmessage?.(binary
    ? (new Uint8Array(raw as Buffer).buffer as TransportMessage)
    : String(raw)));
  socket.on("close", (code, reason) => transport.onclose?.(code, String(reason)));
  socket.on("error", (error) => transport.onerror?.(error));
  const messages: Json[] = [];
  let channel!: SecureChannel;
  await new Promise<void>((resolve, reject) => {
    void openClientSecureChannel(transport, {
      daemonPublicKeyB64: daemonPublicKey,
      handshakeRetryMs: 50,
      events: {
        onopen: () => setImmediate(resolve),
        onmessage: (data) => { if (typeof data === "string") messages.push(JSON.parse(data) as Json); },
      },
    }).then((opened) => { channel = opened; }, reject);
  });
  await until(() => channel);
  return {
    say: (frame: object) => channel.send(JSON.stringify(frame)),
    hear: (type: string) => until(() => messages.find((m) => m.type === type), type),
    close: () => socket.close(),
  };
}

/** A daemon on a fresh home under `root`, with nothing of the machine's own to discover. */
const boot = (base: string, relayUrl?: string) => startDaemon({
  homeDir: join(base, "home"),
  autoDiscoverDefaultAccounts: false,
  notificationSender: { send: async () => ({ sent: true }) },
  accountRoots: { homeDir: join(base, "userhome") },
  scannerRoots: { claudeDir: join(base, "c"), codexDir: join(base, "x"), geminiDir: join(base, "g") },
  config: { host: "127.0.0.1", port: 0, ...(relayUrl ? { relayUrl } : {}) },
});

async function addWorkspace(daemon: RunningDaemon, cwd: string): Promise<string> {
  const added = await fetch(`http://127.0.0.1:${daemon.port}/api/workspaces`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd }),
  });
  return ((await added.json()) as Json).workspace.id as string;
}

/** The owner's commands, checked against the wire schema as they are answered. */
function ownerOf(daemon: () => RunningDaemon) {
  let asked = 0;
  return async (action: string, body: Json, share = "unshared", request = `owner-${++asked}`) => {
    const got = await daemon().team.owner.request({ version: 1, share, request, action, body });
    for (const message of got) {
      if ("seq" in message) TeamEventSchema.parse(message);
      else TeamResponseSchema.parse(message);
    }
    return got as Json[];
  };
}

/** Invites a device and approves its claim; the claim itself is the peer handshake's job. */
async function admit(daemon: RunningDaemon, owner: ReturnType<typeof ownerOf>, share: string, name: string) {
  const device = "device-" + name.toLowerCase();
  const [invite] = await owner("invite", { op: "create" }, share, `invite-${name}`);
  const [repeat] = await owner("invite", { op: "create" }, share, `invite-${name}`);
  expect(repeat).toEqual(invite);
  await enroll(share, invite!.body.invite, device, name, invite!.body.secret);
  const claim = (await daemon.team.owner.claims(share)).find((c) => c.body.invite === invite!.body.invite)!;
  expect(claim.body).toMatchObject({ name, device });
  expect(await actorFor(share, device)).toBeUndefined();
  const [approved] = await owner("approve", { op: "approve", invite: invite!.body.invite, device }, share);
  expect(approved!.type).toBe("accepted");
  return (await actorFor(share, device))!;
}

/** The owner lets a member use the host's AI, or takes that back. */
async function setAI(owner: ReturnType<typeof ownerOf>, share: string, member: Actor, allowed = true) {
  const [answer] = await owner("aiAccess", { member: member.member, allowed }, share);
  expect(answer).toMatchObject({ type: "aiAccess", body: { member: member.member, allowed, catalogs: [] } });
}

let signals: ReturnType<typeof refuseSignals>;
let root = "";
let daemon: RunningDaemon | undefined;
let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
beforeAll(async () => {
  signals = refuseSignals();
  root = await realpath(await mkdtemp(join(tmpdir(), "gomsoon-team-e2e-")));
  works = join(root, "vms");
  await mkdir(works);
  let vms = 0;
  host.openGuest = async () => {
    const work = join(works, "vm-" + ++vms);
    await mkdir(work);
    return new FakeVm(work);
  };
  host.runtime = fakeHostRuntime;
});
afterAll(async () => {
  await daemon?.close();
  await relay?.close();
  await chmod(root, 0o700);
  await rm(root, { recursive: true, force: true });
  expect(signals).not.toHaveBeenCalled();
  signals.mockRestore();
});

describe("a shared project over team channels", () => {
  it("serves two members through join, retransmits, conflict, removal, restart and the end", async () => {
    const project = join(root, "project");
    await mkdir(join(project, "src"), { recursive: true });
    await writeFile(join(project, "src/app.ts"), "app one\n");
    await writeFile(join(project, "src/other.ts"), "other one\n");
    await writeFile(join(project, ".gitignore"), ".env\n");
    await writeFile(join(project, ".env"), "SECRET-MARKER=1\n");
    relay = await startRelay({ host: "127.0.0.1", port: 0, log: () => {} });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    daemon = await boot(root, relayUrl);
    const tree = await addWorkspace(daemon, project);

    // Personal pairing, made before anything is shared.
    const offer = parsePairingUri(daemon.createPairingOffer().uri);
    await until(() => daemon!.getRelayStatus().status === "connected", "the relay");
    const first = await phone(offer.relayUrl, offer.routeId, offer.daemonPublicKey);
    first.say({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Test phone" });
    const { deviceToken } = await first.hear("auth_ok");
    first.close();

    // The owner shares, on a path of the host's own.
    const owner = ownerOf(() => daemon!);
    const [preview] = await owner("share", { op: "preview", project: tree });
    expect(preview!.type).toBe("preview");
    expect(preview!.body.files).toContainEqual({ tree, path: ".env", excluded: "protected" });
    const start = { op: "start", project: tree, preview: preview!.body.preview };
    const [started] = await owner("share", start, "unshared", "start-1");
    const [again] = await owner("share", start, "unshared", "start-1");
    expect(started!.type).toBe("accepted");
    expect(again).toEqual(started);
    const share = started!.share as string;
    expect(daemon.team.owner.shares()).toEqual([{ share, project: tree, ended: false, policy: 0 }]);

    // Two members join: the claim is Task 13's handshake, the approval the owner's command.
    const sam = await admit(daemon, owner, share, "Sam");
    const kim = await admit(daemon, owner, share, "Kim");

    let s = connect(daemon, sam);
    let k = connect(daemon, kim);
    for (const member of [s, k]) {
      const done = await member.ask("history", { of: "events", after: 0, limit: 500 });
      expect(done.type).toBe("accepted");
      const joined = member.events().flatMap((e) => e.body.of === "member" ? [`${e.body.name} ${e.body.state}`] : []);
      expect(joined.sort()).toEqual(["Kim joined", "Owner joined", "Sam joined"]);
      expect(JSON.stringify(member.messages)).not.toMatch(/SECRET-MARKER|device-|secret/);
      // A member cannot do what only the owner does.
      expect((await member.ask("invite", { op: "create" })).body).toEqual({ code: "not_allowed" });
      expect((await member.ask("revoke", { member: kim.member })).body).toEqual({ code: "not_allowed" });
      expect((await member.ask("end", {})).body).toEqual({ code: "not_allowed" });

      // Nobody signs in to a provider of their own, and nobody gives themself the host's.
      for (const [action, body] of [
        ["login", { provider: "codex" }], ["logout", { provider: "codex" }],
        ["consent", { to: "host_trust", provider: "codex", notice: 1 }],
      ] as const) {
        expect((await member.ask(action, body)).body).toEqual({ code: "unsupported" });
      }
      expect((await member.ask("aiAccess", { member: member.actor.member, allowed: true })).body)
        .toEqual({ code: "not_allowed" });
      expect((await member.ask("aiAccess", {})).body)
        .toEqual({ member: member.actor.member, allowed: false, catalogs: [] });
    }

    // Membership alone runs nothing on the host's AI; the owner says who may.
    const request = { tree, chat: null, provider: "codex", text: "Change both files", mode: "auto" };
    expect((await s.ask("send", request, "send-early")).body).toEqual({ code: "not_allowed" });
    for (const member of [s, k]) {
      await setAI(owner, share, member.actor);
      expect((await member.ask("aiAccess", {})).body)
        .toEqual({ member: member.actor.member, allowed: true, catalogs: [catalog] });
    }

    // Both ask at once, from the same state of the project. A repeat starts nothing.
    const samRun = (await s.ask("send", request, "send-sam")).body.run as string;
    expect((await s.ask("send", request, "send-sam")).body.run).toBe(samRun);
    expect((await s.ask("send", { ...request, text: "Something else" }, "send-sam")).body).toEqual({ code: "invalid" });
    await until(() => turns[0], "the first turn");
    const kimRun = (await k.ask("send", request, "send-kim")).body.run as string;
    await until(() => turns[1], "the second turn");
    expect(turns).toHaveLength(2);
    await turns[0]!.write("src/app.ts", "app by Sam\n");
    await turns[0]!.write("src/other.ts", "other by Sam\n");
    await turns[1]!.write("src/app.ts", "app by Kim\n");
    await turns[1]!.write("src/other.ts", "other by Kim\n");

    const change = (member: typeof s, run: string, state: string) => until(
      () => member.events().find((e) => e.type === "file" && e.body.run === run && e.body.state === state),
      `${run} ${state}`);
    turns[0]!.finish("Sam is done");
    await change(s, samRun, "applied");
    turns[1]!.finish("Kim is done");
    expect((await change(k, kimRun, "held")).body.reason).toBe("conflict");
    expect(await readFile(join(project, "src/app.ts"), "utf8")).toBe("app by Sam\n");
    expect(await readFile(join(project, "src/other.ts"), "utf8")).toBe("other by Sam\n");

    // The whole of the later change waits; its author sees both files and may throw it away once.
    const held = await k.ask("held", { tree, change: kimRun });
    expect(held.body.files.map((file: Json) => file.path).sort()).toEqual(["src/app.ts", "src/other.ts"]);
    expect((await s.ask("held", { tree, change: kimRun })).body).toEqual({ code: "not_allowed" });
    const discard = { tree, change: kimRun, revision: held.body.revision, resolution: "discard" };
    expect((await k.ask("resolve", discard, "discard-kim")).type).toBe("accepted");
    expect((await k.ask("resolve", discard, "discard-kim")).type).toBe("accepted");

    // Kim goes on in Sam's chat and the result is applied.
    const chat = s.events().find((e) => e.type === "state" && e.body.run === samRun)!.body.chat as string;
    const identity = await s.ask("history", { of: "context" });
    expect(identity.body.member).toBe(sam.member);
    expect(identity.body.latest).toBeGreaterThan(0);
    expect((await s.ask("history", { of: "context", tree: "other", chat })).body.code).toBe("not_found");
    const context = { of: "context", tree, chat };
    expect((await s.ask("history", context)).body).toEqual({ member: sam.member, paths: [], version: null });
    await writeFile(join(project, ".gitignore"), ".env\n# unrelated\n");
    expect((await k.ask("history", context)).body).toEqual({ member: kim.member, paths: [], version: null });
    await writeFile(join(project, "src/app.ts"), "external change\n");
    const warning = (await k.ask("history", context)).body;
    expect(warning.paths).toEqual(["src/app.ts"]);
    expect(warning.version).toBeTruthy();
    expect((await k.ask("send", { ...request, chat, checked: null })).body.code).toBe("stale");
    const kimNext = (await k.ask("send", { ...request, chat, checked: warning.version, text: "Now go on" })).body.run as string;
    const next = await until(() => turns[2], "the third turn");
    expect(next.prompt).toContain("Change both files");
    expect(next.prompt).toContain('Re-read these changed files before working: ["src/app.ts"]');
    await next.write("src/app.ts", "app by Kim later\n");
    next.finish("Went on");
    await change(k, kimNext, "applied");

    const listed = await s.ask("files", { tree, cursor: null });
    expect(listed.body.files).toEqual([".gitignore", "src/app.ts", "src/other.ts"]);
    const download = await s.ask("download", { tree, path: "src/app.ts" }, "download-1");
    expect(download.body).toMatchObject({ path: "src/app.ts", size: 17 });
    await until(() => s.answers("download-1").find((m) => m.type === "transfer"), "the download");
    expect(Buffer.concat(s.files.get(download.body.transfer)!).toString()).toBe("app by Kim later\n");
    expect((await s.ask("download", { tree, path: ".env" })).body).toEqual({ code: "not_found" });

    // Both work in the same chat. Only one path conflicts. The entire second set waits.
    const pair = turns.length;
    const a = (await s.ask("send", { ...request, chat })).body.run;
    const earlier = await until(() => turns[pair], "first in the shared chat");
    const b = (await k.ask("send", { ...request, chat })).body.run;
    const second = await until(() => turns[pair + 1], "second in the shared chat");
    await earlier.write("src/other.ts", "first edit\n");
    await second.write("src/app.ts", "held with the other file\n");
    await second.write("src/other.ts", "second edit\n");
    earlier.finish("First");
    await change(s, a, "applied");
    second.finish("Second");
    await change(k, b, "held");
    const review = (await k.ask("held", { tree, change: b })).body;
    expect(review.files).toEqual([
      { path: "src/app.ts", change: "modified", conflict: false },
      { path: "src/other.ts", change: "modified", conflict: true },
    ]);
    expect((await s.ask("held", { tree, change: b })).body.code).toBe("not_allowed");
    expect(await readFile(join(project, "src/app.ts"), "utf8")).toBe("app by Kim later\n");
    expect(await readFile(join(project, "src/other.ts"), "utf8")).toBe("first edit\n");
    await writeFile(join(project, ".gomsoonignore"), "src/other.ts\n");
    expect(JSON.stringify((await k.ask("held", { tree, change: b })).body)).not.toContain("src/other.ts");
    await rm(join(project, ".gomsoonignore"));
    expect((await k.ask("resolve", { tree, change: b, revision: review.revision, resolution: "discard" })).type)
      .toBe("accepted");

    // Kim is removed: the connection goes, and nothing Kim kept works.
    const [removed] = await owner("revoke", { member: kim.member }, share);
    expect(removed!.type).toBe("accepted");
    expect(k.open()).toBe(false);
    await expect(dispatch(kim, { version: 1, share, request: "late", action: "send", body: { ...request, chat } }))
      .rejects.toMatchObject({ code: "not_allowed" });
    await until(() => s.events().find((e) => e.body.of === "member" && e.body.state === "removed"), "the removal");
    const seen = s.events().at(-1)!.seq as number;
    const turnsBefore = turns.length;

    // The host restarts. Sam catches up and repeats an old request; nothing runs twice.
    await daemon.close();
    expect(s.open()).toBe(false);
    daemon = await boot(root, relayUrl);
    expect(await actorFor(share, "device-kim")).toBeUndefined();
    s = connect(daemon, (await actorFor(share, "device-sam"))!);
    await s.ask("history", { of: "events", after: seen, limit: 500 });
    expect(s.events().every((e) => e.seq > seen)).toBe(true);
    expect((await s.ask("send", request, "send-sam")).body.run).toBe(samRun);
    const events = await dispatch(s.actor, {
      version: 1, share, request: "send-sam", action: "send", body: request,
    });
    expect(events.some((e) => e.type === "state" && e.body.of === "run" && e.body.run === samRun)).toBe(true);
    expect(turns).toHaveLength(turnsBefore);
    expect(await readFile(join(project, "src/app.ts"), "utf8")).toBe("app by Kim later\n");

    // The phone paired before is still paired, and reaches the personal API only.
    await until(() => daemon!.getRelayStatus().status === "connected", "the relay again");
    const back = await phone(offer.relayUrl, offer.routeId, offer.daemonPublicKey);
    back.say({ type: "device_auth", deviceToken });
    await back.hear("auth_ok");
    back.close();

    // A change still held when sharing ends stays the owner's to look at, on the host alone.
    // The owner's permission outlasts the restart.
    expect((await s.ask("aiAccess", {})).body).toMatchObject({ allowed: true });
    const lastRun = (await s.ask("send", { ...request, text: "Change once more" })).body.run as string;
    const last = await until(() => turns[turnsBefore], "the last turn");
    await last.write("src/app.ts", "app by Sam at the end\n");
    await writeFile(join(project, "src/app.ts"), "app by the host\n");
    last.finish("Done");
    await change(s, lastRun, "held");

    const [ended] = await owner("end", {}, share);
    expect(ended!.type).toBe("accepted");
    expect(s.open()).toBe(false);
    await expect(dispatch(s.actor, { version: 1, share, request: "after", action: "files", body: { tree, cursor: null } }))
      .rejects.toMatchObject({ code: "not_allowed" });
    expect(await actorFor(share, "device-sam")).toBeUndefined();
    const left = await daemon.team.owner.held(share);
    expect(left).toEqual([expect.objectContaining({ change: lastRun, files: [{ path: "src/app.ts", change: "modified" }] })]);
    await daemon.team.owner.discard(share, lastRun, left[0]!.revision);
    expect(await daemon.team.owner.held(share)).toEqual([]);
    expect(await readFile(join(project, "src/app.ts"), "utf8")).toBe("app by the host\n");
    expect(refused).toEqual([]);
  }, 60_000);
});

describe("file bytes over a team channel", () => {
  it("stop before the next part when the file, its rules or the member's access changes", async () => {
    const base = await realpath(await mkdtemp(join(root, "files-")));
    const project = join(base, "project");
    await mkdir(project, { recursive: true });
    const original = Buffer.alloc(900_000, "a");
    await writeFile(join(project, "big.txt"), original);
    await daemon?.close();
    daemon = await boot(base);
    const tree = await addWorkspace(daemon, project);
    const owner = ownerOf(() => daemon!);
    const [preview] = await owner("share", { op: "preview", project: tree });
    const [started] = await owner("share", { op: "start", project: tree, preview: preview!.body.preview });
    const share = started!.share as string;
    const sam = await admit(daemon, owner, share, "Sam");
    const kim = await admit(daemon, owner, share, "Kim");

    /** Starts a download and stops at its first part, which is left unacknowledged. */
    const begin = async (member: ReturnType<typeof connect>, request: string) => {
      const answer = await member.ask("download", { tree, path: "big.txt" }, request);
      expect(answer.type).toBe("download");
      await until(() => member.unacknowledged.length, "the first part");
      return answer.body.transfer as string;
    };
    const outcome = (member: ReturnType<typeof connect>, request: string) =>
      until(() => member.answers(request).find((m) => m.type === "transfer"), "the end of the transfer");
    const release = (member: ReturnType<typeof connect>) => member.unacknowledged.shift()!();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

    const slow = connect(daemon, sam, { holding: true });
    await begin(slow, "rewritten");
    await writeFile(join(project, "big.txt"), Buffer.alloc(900_000, "b"));
    release(slow);
    expect((await outcome(slow, "rewritten")).body).toMatchObject({ state: "failed", code: "stale" });
    expect(slow.parts()).toBe(1);

    await begin(slow, "excluded");
    await writeFile(join(project, ".gomsoonignore"), "big.txt\n");
    release(slow);
    expect((await outcome(slow, "excluded")).body).toMatchObject({ state: "failed", code: "stale" });
    expect(slow.parts()).toBe(2);
    expect((await slow.ask("download", { tree, path: "big.txt" })).body).toEqual({ code: "not_found" });
    await rm(join(project, ".gomsoonignore"));
    await writeFile(join(project, "big.txt"), original);

    // A finished copy stays as it was taken, whatever the host does to the original.
    const quick = connect(daemon, sam);
    const done = await quick.ask("download", { tree, path: "big.txt" }, "whole");
    expect((await outcome(quick, "whole")).body.state).toBe("done");
    await writeFile(join(project, "big.txt"), "changed afterwards\n");
    expect(Buffer.concat(quick.files.get(done.body.transfer)!).equals(original)).toBe(true);
    await writeFile(join(project, "big.txt"), original);

    // A message's file comes the same way, by the reference in the history.
    await setAI(owner, share, sam);
    const run = (await quick.ask("send", { tree, chat: null, provider: "codex", text: "Start", mode: "auto" })).body.run;
    (await until(() => turns.find((turn) => turn.prompt === "Start"), "the turn")).finish("Started");
    await until(() => quick.events().find((e) => e.body.run === run && e.body.state === "completed"), "the end");
    const chat = quick.events().find((e) => e.body.of === "run" && e.body.run === run)!.body.chat as string;
    const uploads = new AttachmentStore(join(base, "home"));
    const upload = "a".repeat(32);
    const notes = Buffer.from("notes for the team\n");
    await uploads.create(chat, { uploadId: upload, name: "notes.txt", mimeType: "text/plain", size: notes.length });
    await uploads.append(chat, upload, 0, notes.toString("base64"));
    await quick.ask("send", { tree, chat, provider: "codex", text: "Read this", mode: "auto", attachments: [upload] });
    const message = await until(() => quick.events().find((e) => e.body.text === "Read this"), "the message");
    const reference = message.body.attachments[0].attachment as string;
    const file = await quick.ask("attachment", { tree, chat, attachment: reference }, "notes");
    expect(file.body).toMatchObject({ attachment: reference, size: notes.length });
    expect((await outcome(quick, "notes")).body.state).toBe("done");
    expect(Buffer.concat(quick.files.get(file.body.transfer)!)).toEqual(notes);
    expect((await quick.ask("attachment", { tree, chat, attachment: "a-unknown" })).body).toEqual({ code: "not_found" });
    (await until(() => turns.find((turn) => turn.prompt.includes("Read this")), "the turn")).finish("Read");

    const other = connect(daemon, kim, { holding: true });
    await begin(other, "removed");
    await owner("revoke", { member: kim.member }, share);
    release(other);
    await settle();
    expect(other.open()).toBe(false);
    expect(other.parts()).toBe(1);
    const again = connect(daemon, kim);
    expect(again.open()).toBe(false);

    const last = connect(daemon, sam, { holding: true });
    await begin(last, "ended");
    await owner("end", {}, share);
    release(last);
    await settle();
    expect(last.open()).toBe(false);
    expect(last.parts()).toBe(1);
    const late = connect(daemon, sam);
    expect(late.open()).toBe(false);
  }, 60_000);
});

describe("a part of a file that is waiting for room", () => {
  it("is not sent once the permission for the file or the held change is gone", async () => {
    const base = await realpath(await mkdtemp(join(root, "waiting-")));
    const project = join(base, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".gitignore"), "local.bin\n");
    await writeFile(join(project, "local.bin"), Buffer.alloc(900_000, "l"));
    await writeFile(join(project, "big.txt"), "one\n");
    await promisify(execFile)("git", ["-C", project, "init", "-q"]);
    await daemon?.close();
    daemon = await boot(base);
    const tree = await addWorkspace(daemon, project);
    const owner = ownerOf(() => daemon!);
    const [preview] = await owner("share", { op: "preview", project: tree });
    const [started] = await owner("share", { op: "start", project: tree, preview: preview!.body.preview });
    const share = started!.share as string;
    const sam = await admit(daemon, owner, share, "Sam");
    expect((await owner("grantFile", { op: "grant", tree, path: "local.bin", policy: 0 }, share))[0]!.type)
      .toBe("accepted");

    const author = connect(daemon, sam);
    await setAI(owner, share, sam);
    const run = (await author.ask("send", { tree, chat: null, provider: "codex", text: "Big", mode: "auto" }))
      .body.run as string;
    const turn = await until(() => turns.find((t) => t.prompt === "Big"), "the turn");
    await turn.write("big.txt", "x".repeat(600_000));
    await writeFile(join(project, "big.txt"), "mine\n");
    turn.finish("Done");
    await until(() => author.events().find((e) => e.body.run === run && e.body.state === "held"), "the held change");
    const held = await author.ask("held", { tree, change: run });
    author.close();

    /** Takes one part, fills the window, lets that part go, and only then takes away what allowed it. */
    async function takenAway(action: string, body: Json, request: string, take: () => Promise<Json[]>) {
      const pipes = vi.spyOn(wire, "teamPipe");
      const member = connect(daemon!, sam, { holding: true });
      const sender = pipes.mock.calls.findIndex(([, options]) => options.allowed !== undefined);
      const hostPipe = pipes.mock.results[sender]?.value;
      pipes.mockRestore();
      if (!hostPipe) throw new Error("Missing host pipe");
      const chunks = vi.spyOn(hostPipe, "chunk");
      const answer = await member.ask(action, body, request);
      expect(answer.type).toBe(action);
      await until(() => member.unacknowledged.length, "the first part");
      member.hold(true);
      // Queue a frame that fits only after the first part is acknowledged.
      // Once sent, it leaves less than one part free until the member resumes.
      const padding = "x".repeat(wire.WINDOW_BYTES - PART_BYTES / 2);
      const sent = hostPipe.send({ padding });
      member.unacknowledged.shift()!();
      await sent;
      await until(() => member.unacknowledged.length && chunks.mock.calls.length === 2, "the queued second part");
      chunks.mockRestore();
      expect(member.parts()).toBe(1);
      expect((await take())[0]!.type).toBe("accepted");
      member.hold(false);
      const outcome = await until(() => {
        while (member.unacknowledged.length) member.unacknowledged.shift()!();
        return member.answers(request).find((m) => m.type === "transfer");
      }, "the end of the transfer");
      expect(member.parts()).toBe(1);
      expect(outcome.body).toMatchObject({ state: "failed", code: "stale" });
      member.close();
    }

    await takenAway("download", { tree, path: "local.bin" }, "granted", () =>
      owner("grantFile", { op: "withdraw", tree, path: "local.bin", policy: 1 }, share));

    const revision = held.body.revision as number;
    await takenAway("heldFile", { tree, change: run, revision, path: "big.txt" }, "held", () =>
      owner("resolve", { tree, change: run, revision, resolution: "discard" }, share));
  }, 120_000);
});

describe("the other team commands", () => {
  it("serve the owner's own window and what else members may ask", async () => {
    const base = await realpath(await mkdtemp(join(root, "other-")));
    const project = join(base, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "app.ts"), "one\n");
    await writeFile(join(project, ".gitignore"), "notes.local\n");
    await writeFile(join(project, "notes.local"), "for the team after all\n");
    const git = promisify(execFile);
    const run = (...args: string[]) => git("git", ["-C", project, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    await run("init", "-b", "main");
    await run("add", "-A");
    await run("-c", "user.name=Dev", "-c", "user.email=dev@example.com", "commit", "-m", "start");
    await daemon?.close();
    daemon = await boot(base);
    const tree = await addWorkspace(daemon, project);
    const owner = ownerOf(() => daemon!);
    const [preview] = await owner("share", { op: "preview", project: tree });
    const [started] = await owner("share", { op: "start", project: tree, preview: preview!.body.preview });
    const share = started!.share as string;
    const sam = connect(daemon, await admit(daemon, owner, share, "Sam"));
    const kim = connect(daemon, await admit(daemon, owner, share, "Kim"));

    // The owner's window uses its own AI over a connection of the host's own.
    const heard: Json[] = [];
    const window_ = await daemon.team.connectOwner(share, (message) => void heard.push(message));
    let asked = 0;
    const say = async (action: string, body: Json) => {
      const request = `window-${++asked}`;
      window_.send({ version: 1, share, request, action, body });
      return until(() => heard.find((m) => m.request === request && m.seq === undefined), action);
    };
    expect((await say("aiAccess", {})).body).toMatchObject({ allowed: true, catalogs: [catalog] });
    expect((await say("login", { provider: "codex" })).body).toEqual({ code: "unsupported" });

    await sam.ask("history", { of: "events", after: 0, limit: 500 });
    await setAI(owner, share, sam.actor);
    await sam.send("typing", { tree, chat: "chat-new", active: true }, "typing-1");
    await until(() => kim.messages.find((m) => m.type === "typing" && m.body.active), "typing");
    expect(sam.messages.some((m) => m.type === "typing")).toBe(false);

    // A file the owner lets through is told of and listed; an old policy version is not taken.
    expect((await sam.ask("files", { tree, cursor: null })).body.files).not.toContain("notes.local");
    const grant = { op: "grant", tree, path: "notes.local", policy: 0 };
    expect((await owner("grantFile", grant, share))[0]!.type).toBe("accepted");
    await until(() => sam.events().find((e) => e.body.of === "access" && e.body.shared), "the grant");
    expect((await sam.ask("files", { tree, cursor: null })).body.files).toContain("notes.local");
    expect((await owner("grantFile", grant, share))[0]!.body).toEqual({ code: "stale" });
    const origin = { op: "grant", origin: "https://api.example.com", purpose: "Test data" };
    expect((await owner("grantOrigin", { ...origin, policy: 0 }, share))[0]!.body).toEqual({ code: "stale" });
    expect((await owner("grantOrigin", { ...origin, policy: 1 }, share))[0]!.type).toBe("accepted");

    const made = await sam.ask("createTree", { name: "Another", from: tree }, "tree-1");
    expect(made.type).toBe("tree");
    expect((await sam.ask("createTree", { name: "Another", from: tree }, "tree-1")).body).toEqual(made.body);
    await until(() => kim.events().find((e) => e.body.of === "tree" && e.body.tree === made.body.tree), "the tree");

    // Archiving a chat with someone else's run is confirmed by one who may stop it.
    const text = { tree, chat: null, provider: "codex", text: "Long work", mode: "auto" };
    const running = (await sam.ask("send", text)).body.run as string;
    await until(() => turns.find((turn) => turn.prompt === "Long work"), "the turn");
    const chat = sam.events().find((e) => e.body.run === running && e.body.of === "run")!.body.chat as string;
    expect((await kim.ask("archive", { tree, chat })).body).toEqual({ code: "not_allowed" });
    await setAI(owner, share, kim.actor);
    const listed = await kim.ask("archive", { tree, chat });
    expect(listed.body.runs).toEqual([{ run: running, member: sam.actor.member }]);
    expect((await kim.ask("archive", { tree, chat, confirmation: listed.body.confirmation })).body)
      .toEqual({ code: "not_allowed" });
    const own = await sam.ask("archive", { tree, chat });
    expect((await sam.ask("archive", { tree, chat, confirmation: own.body.confirmation })).type).toBe("accepted");
    await until(() => sam.events().find((e) => e.body.run === running && e.body.state === "cancelled"), "the stop");
    expect((await sam.ask("restore", { tree, chat })).type).toBe("accepted");

    // Taking the permission back stops what runs and refuses more; the membership stays.
    const cut = (await sam.ask("send", { ...text, text: "Cut short" })).body.run as string;
    await until(() => turns.find((turn) => turn.prompt === "Cut short"), "the turn");
    await setAI(owner, share, sam.actor, false);
    await until(() => sam.events().find((e) => e.body.run === cut && e.body.state === "cancelled"), "the stop");
    expect((await sam.ask("send", { ...text, text: "After withdrawal" })).body).toEqual({ code: "not_allowed" });
    expect(sam.open()).toBe(true);

    // Leaving ends the connection at once; nothing of that membership works again.
    await kim.send("leave", {}, "leave-kim");
    await until(() => !kim.open(), "the end of the connection");
    expect(await actorFor(share, "device-kim")).toBeUndefined();
    await until(() => sam.events().find((e) => e.body.of === "member" && e.body.state === "left"), "the leaving");

    window_.close();
  }, 60_000);
});
