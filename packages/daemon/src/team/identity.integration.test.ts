/**
 * Sign-in and runs through the real modules and the real VM gateway rules,
 * against a controlled stand-in for the provider CLI. Its message shapes are
 * those of codex-app-server 0.179.0. No VM, account or network is used here.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Egress } from "./egress.js";
import type { CliEvents, CommandIo, Guest } from "./guest.js";
import { login, revokeLogin, watchLogin, type LoginEvent } from "./login.js";
import type { Identity } from "./identity.js";
import { ProviderRunError, runProvider } from "./provider.js";

const host = vi.hoisted(() => ({
  openGuest: undefined as unknown as (run: string, image: string) => Promise<unknown>,
}));
vi.mock("./guest.js", () => ({
  openGuest: (run: string, image: string) => host.openGuest(run, image),
  startCli: async (guest: { codex: { attach(events: CliEvents): unknown } }, events: CliEvents) =>
    guest.codex.attach(events),
  guestEgress: (guest: { egress: Egress }) => guest.egress,
}));

type Message = { id?: number; method?: string; params?: any; result?: any; error?: any };

class FakeCodex {
  received: Message[] = [];
  events!: CliEvents;
  account: unknown = { type: "chatgpt", email: "member@example.com", planType: "free" };
  autoComplete = true;
  isolates = true;
  loginUrl = "https://auth.openai.com/codex/device";
  loginError: string | undefined;
  /** Set to keep the first answer back until the test releases it. */
  held: (() => void) | undefined;
  holdStart = false;
  private threads = 0;
  private turns = 0;
  private asked = 0;
  private readonly answers = new Map<string, (message: Message) => void>();

  attach(events: CliEvents) {
    this.events = events;
    return { write: async (text: string) => { for (const row of text.trim().split("\n")) this.accept(JSON.parse(row)); } };
  }
  /** Methods whose replies are kept back until released. */
  holding = new Set<string>();
  private kept: [string, () => void][] = [];
  /** What follows the answer to turn/start, in the same read. */
  burst?: (threadId: string) => object[];
  release(method: string) {
    this.holding.delete(method);
    for (const [held, answer] of this.kept) if (held === method) answer();
    this.kept = this.kept.filter(([held]) => held !== method);
  }
  methods() { return this.received.map((message) => message.method).filter(Boolean); }
  sent(method: string) { return this.received.filter((message) => message.method === method).map((message) => message.params); }
  emit(message: object) { this.events.data(JSON.stringify(message) + "\n"); }
  notify(method: string, params: object) { this.emit({ method, params }); }
  complete(success: boolean) {
    this.notify("account/login/completed", { loginId: "login-1", success, error: success ? null : "denied for member@example.com" });
  }
  /** A request from the CLI to the host, with the host's reply. */
  ask(method: string, params: object): Promise<Message> {
    const id = "s" + ++this.asked;
    return new Promise((resolve) => {
      this.answers.set(id, resolve);
      this.emit({ id, method, params });
    });
  }
  tool(threadId: string, name: string, args: unknown) {
    return this.ask("item/tool/call", { threadId, turnId: "turn-1", callId: "c", tool: name, arguments: args });
  }
  private accept(message: Message) {
    this.received.push(message);
    if (message.method === undefined) return this.answers.get(String(message.id))?.(message);
    if (message.id === undefined) return;
    const reply = (result: unknown) => {
      const answer = () => queueMicrotask(() => this.emit({ id: message.id, result }));
      if (this.holding.has(message.method!)) this.kept.push([message.method!, answer]);
      else answer();
    };
    switch (message.method) {
      case "initialize":
        if (this.holdStart) return void (this.held = () => reply({}));
        return reply({});
      case "account/login/start":
        if (this.loginError) {
          return queueMicrotask(() => this.emit({ id: message.id, error: { code: -32603, message: this.loginError } }));
        }
        reply({ type: "chatgptDeviceCode", loginId: "login-1", verificationUrl: this.loginUrl, userCode: "ABCD-12345" });
        if (this.autoComplete) queueMicrotask(() => queueMicrotask(() => this.complete(true)));
        return;
      case "account/read": return reply({ account: this.account, requiresOpenaiAuth: true });
      case "thread/start":
        return reply({ isolatedDynamicTools: this.isolates, instructionSources: [], thread: { id: "thread-" + ++this.threads } });
      case "turn/start": {
        const result = { turn: { id: "turn-" + ++this.turns, status: "inProgress", items: [] } };
        if (!this.burst) return reply(result);
        const lines = [{ id: message.id, result }, ...this.burst(message.params.threadId)];
        return queueMicrotask(() => this.events.data(lines.map((line) => JSON.stringify(line) + "\n").join("")));
      }
      default: return reply({});
    }
  }
  say(threadId: string, delta: string) {
    this.notify("item/agentMessage/delta", { threadId, turnId: "turn-1", itemId: "m", delta });
  }
  finish(threadId: string, status = "completed", codexErrorInfo?: unknown) {
    this.notify("turn/completed", {
      threadId,
      turn: { id: "turn-1", items: [], status, error: codexErrorInfo ? { message: "for member@example.com", codexErrorInfo } : null },
    });
  }
}

class FakeVm {
  readonly codex = new FakeCodex();
  readonly egress = new Egress(async () => {});
  closed = false;
  failures = 0;
  constructor(readonly image: string) {}
  async close() {
    if (this.failures > 0) {
      this.failures--;
      throw new Error("Guest shutdown timed out");
    }
    this.closed = true;
    this.egress.close();
    this.codex.events?.end();
  }
}

let vms: FakeVm[] = [];
let prepare: (vm: FakeVm) => void = () => {};
host.openGuest = async (_run, image) => {
  const vm = new FakeVm(image);
  prepare(vm);
  vms.push(vm);
  return vm;
};

let shares = 0;
const used: Identity[] = [];
function member(name = "a", share = "share-" + ++shares, provider = "codex"): Identity {
  const who = { share, member: name, provider };
  used.push(who);
  return who;
}
afterEach(async () => {
  for (const vm of vms) vm.failures = 0;
  while (used.length) await revokeLogin(used.pop()!).catch(() => {});
  vms = [];
  prepare = () => {};
  vi.useRealTimers();
});

function watch(who: Identity) {
  const events: LoginEvent[] = [];
  watchLogin(who, (event) => events.push(event));
  return events;
}

async function signedIn(who: Identity) {
  expect(await login(who)).toBe("ready");
  return vms.at(-1)!;
}

/** A project VM of one share that records the commands routed to it. */
function project(share: string, printed = "", code = 0) {
  const egress = new Egress(async () => {});
  egress.bind(share);
  const calls: { argv: string[]; input?: string }[] = [];
  const guest = {
    egress,
    async exec(argv: string[], io?: CommandIo) {
      calls.push({ argv, input: io?.input?.toString() });
      if (printed) io?.output?.(Buffer.from(printed));
      return code;
    },
  };
  return { guest: guest as unknown as Guest, calls };
}

/** A project VM whose command keeps running until the test lets its stop take effect. */
function busy(share: string) {
  const egress = new Egress(async () => {});
  egress.bind(share);
  const calls: string[][] = [];
  const state = { asked: false, release: () => {} };
  const guest = {
    egress,
    exec(argv: string[], io?: CommandIo) {
      calls.push(argv);
      void io?.cancel?.then(() => { state.asked = true; });
      return new Promise<number>((resolve) => { state.release = () => resolve(130); });
    },
  };
  return { guest: guest as unknown as Guest, calls, state };
}

/** Whether a promise has settled by the time pending work has run. */
async function settled(promise: Promise<unknown>) {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

const never = () => new AbortController().signal;

/** Starts reading a run and waits until its turn has begun. */
async function running(vm: FakeVm, guest: Guest, who: Identity, signal = never()) {
  const chunks: string[] = [];
  const before = vm.codex.sent("turn/start").length;
  const done = (async () => {
    for await (const chunk of runProvider(guest, who, "hello", signal)) chunks.push(chunk);
  })();
  done.catch(() => {});
  await vi.waitFor(() => expect(vm.codex.sent("turn/start").length).toBeGreaterThan(before));
  await new Promise((resolve) => setImmediate(resolve));
  const threadId: string = vm.codex.sent("turn/start").at(-1).threadId;
  return { chunks, done, threadId };
}

const code = (expected: string) => expect.objectContaining({ code: expected });

describe("sign-in", () => {
  it.each(["claude", "antigravity", "gemini", "someone-else"])("starts nothing for %s", async (provider) => {
    const who = member("a", undefined, provider);
    const events = watch(who);
    expect(await login(who)).toBe("unavailable");
    expect(vms).toEqual([]);
    expect(events).toEqual([{ state: "unavailable" }]);
  });

  it("shows the official device link to its own member only, with the host trust notice", async () => {
    const who = member("a");
    const own = watch(who);
    const others = [watch(member("b", who.share)), watch(member("a", "share-other"))];
    prepare = (vm) => { vm.codex.autoComplete = false; };
    const result = login(who);
    await vi.waitFor(() => expect(own).toHaveLength(1));
    expect(own[0]).toMatchObject({
      state: "pending", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-12345",
    });
    expect((own[0] as { notice: string }).notice).toMatch(/host.*administrator/i);
    expect(watch(who)).toEqual([own[0]]);
    vms[0].codex.complete(true);
    expect(await result).toBe("ready");
    expect(own.at(-1)).toMatchObject({ state: "ready" });
    expect(others).toEqual([[], []]);
    expect(JSON.stringify(own)).not.toContain("example.com");
    expect(vms[0].codex.sent("account/login/start")).toEqual([{ type: "chatgptDeviceCode" }]);
  });

  it("gives each member a separate reserved VM, and one sign-in per member", async () => {
    const a = member("a");
    const b = member("b", a.share);
    expect(await Promise.all([login(a), login(a), login(b)])).toEqual(["ready", "ready", "ready"]);
    expect(await login(a)).toBe("ready");
    expect(vms.map((vm) => vm.image)).toEqual(["codex", "codex"]);
    for (const vm of vms) {
      expect(() => vm.egress.claimProject()).toThrow(/provider/i);
    }
  });

  it.each([
    ["an API key account", (codex: FakeCodex) => { codex.account = { type: "apiKey" }; }],
    ["no account", (codex: FakeCodex) => { codex.account = null; }],
    ["device sign-in that is turned off", (codex: FakeCodex) => { codex.loginError = "disabled for member@example.com"; }],
    ["a link that is not the provider's", (codex: FakeCodex) => { codex.loginUrl = "https://auth.openai.com.example.net/x"; }],
  ])("stays unavailable and removes the VM for %s", async (_name, set) => {
    const who = member();
    const events = watch(who);
    prepare = (vm) => set(vm.codex);
    expect(await login(who)).toBe("unavailable");
    expect(vms[0].closed).toBe(true);
    expect(events.at(-1)).toEqual({ state: "unavailable" });
    expect(JSON.stringify(events)).not.toContain("example");
  });

  it.each(["free", "plus", "pro"])("signs in a member's own %s account and runs with it", async (planType) => {
    const who = member();
    prepare = (vm) => {
      vm.codex.account = { type: "chatgpt", email: "member@example.com", planType };
      vm.codex.burst = (threadId) => [
        { method: "item/agentMessage/delta", params: { threadId, delta: "ready" } },
        { method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed" } } },
      ];
    };
    await signedIn(who);
    const chunks: string[] = [];
    for await (const chunk of runProvider(project(who.share).guest, who, "hello", never())) chunks.push(chunk);
    expect(chunks).toEqual(["ready"]);
  });

  it.each([0, 100])("shares one removal while signing out is slow (%i failed closes)", async (failures) => {
    const who = member();
    const vm = await signedIn(who);
    vm.codex.holding.add("account/logout");
    const first = revokeLogin(who);
    const second = revokeLogin(who);
    const again = login(who);
    first.catch(() => {});
    second.catch(() => {});
    expect(await settled(second)).toBe(false);
    expect(await settled(again)).toBe(false);
    expect(vms).toHaveLength(1);
    vm.failures = failures;
    vm.codex.release("account/logout");
    if (failures) {
      await expect(first).rejects.toThrow(/pending/i);
      await expect(second).rejects.toThrow(/pending/i);
      expect(await again).toBe("unavailable");
      expect(vms).toHaveLength(1);
      vm.failures = 0;
      expect(await login(who)).toBe("ready");
    } else {
      await Promise.all([first, second]);
      expect(await again).toBe("ready");
    }
    expect(vm.closed).toBe(true);
    expect(vms).toHaveLength(2);
  });

  it.each(["revoked", "lost"])("opens no new VM for a watcher that signs in as the old one is %s", async (how) => {
    const who = member();
    const vm = await signedIn(who);
    vm.failures = 100;
    let again: Promise<string> | undefined;
    watchLogin(who, (event) => {
      if (event.state === "signed_out") again ??= login(who);
    });
    if (how === "revoked") await expect(revokeLogin(who)).rejects.toThrow(/pending/i);
    else vm.codex.events.end();
    expect(await again).toBe("unavailable");
    expect(vms).toHaveLength(1);
  });

  it("keeps a watcher's own failure from the other watchers and from the removal", async () => {
    const who = member();
    watchLogin(who, () => { throw new Error("watcher failed"); });
    watchLogin(who, async () => { throw new Error("watcher rejected"); });
    const events = watch(who);
    const vm = await signedIn(who);
    await revokeLogin(who);
    expect(events.map((event) => event.state)).toEqual(["pending", "ready", "signed_out"]);
    expect(vm.codex.methods()).toContain("account/logout");
    expect(vm.closed).toBe(true);
  });

  it("stays unavailable when the sign-in is refused", async () => {
    const who = member();
    prepare = (vm) => { vm.codex.autoComplete = false; };
    const result = login(who);
    await vi.waitFor(() => expect(vms[0]?.codex.methods()).toContain("account/login/start"));
    vms[0].codex.complete(false);
    expect(await result).toBe("unavailable");
    expect(vms[0].closed).toBe(true);
  });

  it("abandons a pending sign-in when it is revoked", async () => {
    const who = member();
    const events = watch(who);
    prepare = (vm) => { vm.codex.autoComplete = false; };
    const result = login(who);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await revokeLogin(who);
    expect(await result).toBe("unavailable");
    expect(vms[0].closed).toBe(true);
    expect(events.at(-1)).toEqual({ state: "signed_out" });
    expect(watch(who)).toEqual([{ state: "signed_out" }]);
  });

  it("blocks reuse the moment it is revoked, signs out and uses a new VM next time", async () => {
    const who = member();
    const vm = await signedIn(who);
    const { guest, calls } = project(who.share);
    const revoked = revokeLogin(who);
    await expect(runProvider(guest, who, "x", never())[Symbol.asyncIterator]().next()).rejects.toEqual(code("signed_out"));
    await revoked;
    expect(vm.codex.methods()).toContain("account/logout");
    expect(vm.codex.methods()).not.toContain("thread/start");
    expect(vm.closed).toBe(true);
    expect(calls).toEqual([]);
    expect(await signedIn(who)).not.toBe(vm);
  });

  it("retries a failed removal and refuses a new sign-in until it succeeds", async () => {
    const who = member();
    const vm = await signedIn(who);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vm.failures = 3;
    await expect(revokeLogin(who)).rejects.toThrow(/pending/i);
    expect(await login(who)).toBe("unavailable");
    expect(vms).toHaveLength(1);
    expect(vm.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(vm.closed).toBe(true);
    vi.useRealTimers();
    expect(await login(who)).toBe("ready");
  });

  it("signs nobody in when it is revoked right after it was asked for", async () => {
    const who = member();
    const result = login(who);
    await revokeLogin(who);
    expect(await result).toBe("unavailable");
    expect(vms.every((vm) => vm.closed)).toBe(true);
  });

  it("asks for no sign-in code once revoked, even while its VM is slow to go", async () => {
    const who = member();
    const events = watch(who);
    prepare = (vm) => { vm.codex.holdStart = true; vm.failures = 100; };
    const result = login(who);
    await vi.waitFor(() => expect(vms[0]?.codex.held).toBeDefined());
    await revokeLogin(who).catch(() => {});
    vms[0].codex.held!();
    expect(await result).toBe("unavailable");
    expect(vms[0].codex.methods()).not.toContain("account/login/start");
    expect(events.map((event) => event.state)).toEqual(["signed_out"]);
  });

  it("reports a member as signed out when their VM is lost", async () => {
    const who = member();
    const events = watch(who);
    const vm = await signedIn(who);
    await vm.close();
    expect(events.at(-1)).toEqual({ state: "signed_out" });
    await expect(runProvider(project(who.share).guest, who, "x", never())[Symbol.asyncIterator]().next())
      .rejects.toEqual(code("signed_out"));
  });
});

describe("runs", () => {
  it("start nothing without the member's own sign-in", async () => {
    const a = member("a");
    const vm = await signedIn(a);
    const b = member("b", a.share);
    const { guest, calls } = project(a.share);
    await expect(runProvider(guest, b, "x", never())[Symbol.asyncIterator]().next()).rejects.toEqual(code("signed_out"));
    expect(vm.codex.methods()).not.toContain("thread/start");
    expect(calls).toEqual([]);
  });

  it("refuse a project VM of another share, or one that is not a project VM", async () => {
    const who = member();
    const vm = await signedIn(who);
    const unbound = { egress: new Egress(async () => {}) } as unknown as Guest;
    for (const guest of [project("share-other").guest, unbound, vm as unknown as Guest]) {
      await expect(runProvider(guest, who, "x", never())[Symbol.asyncIterator]().next())
        .rejects.toEqual(code("unavailable"));
    }
    expect(vm.codex.methods()).not.toContain("thread/start");
  });

  it("use a fresh thread with project tools only and yield nothing but reply text", async () => {
    const who = member();
    const vm = await signedIn(who);
    const run = await running(vm, project(who.share).guest, who);
    const [start] = vm.codex.sent("thread/start");
    expect(start).toMatchObject({
      isolatedDynamicTools: true, ephemeral: true, environments: [], sandbox: "read-only", approvalPolicy: "never",
    });
    expect(start.baseInstructions).toEqual(expect.any(String));
    expect(start.developerInstructions).toEqual(expect.any(String));
    expect(start.dynamicTools.map((tool: { name: string }) => tool.name)).toEqual(
      ["run_command", "read_file", "write_file", "install_packages"]);
    expect(vm.codex.sent("turn/start")[0].input).toEqual([{ type: "text", text: "hello", text_elements: [] }]);
    vm.codex.say(run.threadId, "Hel");
    vm.codex.notify("thread/tokenUsage/updated", { threadId: run.threadId, tokenUsage: { total: 9 } });
    vm.codex.notify("account/updated", { email: "member@example.com" });
    vm.codex.say("thread-of-someone-else", "private");
    vm.codex.say(run.threadId, "lo");
    vm.codex.finish(run.threadId);
    await run.done;
    expect(run.chunks).toEqual(["Hel", "lo"]);
  });

  it("send nothing when the CLI does not confirm the isolation", async () => {
    const who = member();
    prepare = (vm) => { vm.codex.isolates = false; };
    const vm = await signedIn(who);
    await expect(runProvider(project(who.share).guest, who, "x", never())[Symbol.asyncIterator]().next())
      .rejects.toEqual(code("unavailable"));
    expect(vm.codex.methods()).not.toContain("turn/start");
  });

  it("run tools in the requesting run's project VM only", async () => {
    const who = member();
    const vm = await signedIn(who);
    const first = project(who.share, "one\n", 2);
    const second = project(who.share, "two\n");
    const a = await running(vm, first.guest, who);
    const b = await running(vm, second.guest, who);
    const ran = await vm.codex.tool(a.threadId, "run_command", { argv: ["npm", "test"] });
    expect(ran.result).toEqual({ success: true, contentItems: [{ type: "inputText", text: "exit 2\none\n" }] });
    const read = await vm.codex.tool(b.threadId, "read_file", { path: "src/a.js" });
    expect(read.result).toEqual({ success: true, contentItems: [{ type: "inputText", text: "two\n" }] });
    const wrote = await vm.codex.tool(b.threadId, "write_file", { path: "src/b.js", content: "new" });
    expect(wrote.result.success).toBe(true);
    expect(first.calls.map((call) => call.argv)).toEqual([["npm", "test"]]);
    expect(second.calls.map((call) => [call.argv.slice(3), call.input]))
      .toEqual([[["--", "./src/a.js"], undefined], [["--", "./src/b.js"], "new"]]);
    for (const run of [a, b]) vm.codex.finish(run.threadId);
    await Promise.all([a.done, b.done]);
  });

  it("refuse tools and paths it did not offer", async () => {
    const who = member();
    const vm = await signedIn(who);
    const { guest, calls } = project(who.share);
    const run = await running(vm, guest, who);
    for (const [name, args] of [
      ["shell_command", { command: "id" }], ["run_command", { argv: "id" }], ["run_command", { argv: [] }],
      ["read_file", { path: "/etc/passwd" }], ["read_file", { path: "../secret" }], ["write_file", { path: "a/../../b", content: "x" }],
      ["write_file", { path: "a" }],
    ] as const) {
      expect((await vm.codex.tool(run.threadId, name, args)).result.success, name + JSON.stringify(args)).toBe(false);
    }
    expect(calls).toEqual([]);
    expect((await vm.codex.tool("thread-unknown", "run_command", { argv: ["id"] })).error).toBeDefined();
    vm.codex.finish(run.threadId);
    await run.done;
  });

  it.each(["commandExecution", "fileChange", "mcpToolCall", "webSearch"])("stop if the CLI uses its own %s", async (type) => {
    const who = member();
    const vm = await signedIn(who);
    const run = await running(vm, project(who.share).guest, who);
    vm.codex.notify("item/started", { threadId: run.threadId, turnId: "turn-1", item: { type, id: "x" } });
    await expect(run.done).rejects.toEqual(code("unavailable"));
    expect(vm.codex.methods()).toContain("turn/interrupt");
  });

  it("tell a used-up limit apart and keep the sign-in", async () => {
    const who = member();
    const vm = await signedIn(who);
    const run = await running(vm, project(who.share).guest, who);
    vm.codex.finish(run.threadId, "failed", "usageLimitExceeded");
    const error = await run.done.then(() => undefined, (reason: Error) => reason);
    expect(error).toBeInstanceOf(ProviderRunError);
    expect(error).toEqual(code("usage_limit"));
    expect(error!.message).not.toContain("example.com");
    expect(vm.closed).toBe(false);
  });

  it.each(["unauthorized", { httpConnectionFailed: { httpStatusCode: 401 } }])(
    "end an expired sign-in (%o) so that the member signs in again", async (info) => {
      const who = member();
      const events = watch(who);
      const vm = await signedIn(who);
      const run = await running(vm, project(who.share).guest, who);
      vm.codex.finish(run.threadId, "failed", info);
      await expect(run.done).rejects.toEqual(code("signed_out"));
      await vi.waitFor(() => expect(vm.closed).toBe(true));
      expect(events.at(-1)).toEqual({ state: "signed_out" });
    });

  it("cancel the turn and run no later tool", async () => {
    const who = member();
    const vm = await signedIn(who);
    const { guest, calls } = project(who.share);
    const controller = new AbortController();
    const run = await running(vm, guest, who, controller.signal);
    controller.abort();
    await expect(run.done).rejects.toEqual(code("cancelled"));
    expect(vm.codex.sent("turn/interrupt")).toEqual([{ threadId: run.threadId, turnId: "turn-1" }]);
    const late = await vm.codex.tool(run.threadId, "run_command", { argv: ["id"] });
    expect(late.result?.success).not.toBe(true);
    expect(calls).toEqual([]);
    expect(vm.closed).toBe(false);
  });

  it("finish a cancelled run only after its running command has stopped", async () => {
    const who = member();
    const vm = await signedIn(who);
    const { guest, calls, state } = busy(who.share);
    const controller = new AbortController();
    const run = await running(vm, guest, who, controller.signal);
    const first = vm.codex.tool(run.threadId, "run_command", { argv: ["long"] });
    const second = vm.codex.tool(run.threadId, "run_command", { argv: ["queued"] });
    await vi.waitFor(() => expect(calls).toEqual([["long"]]));
    controller.abort();
    await vi.waitFor(() => expect(state.asked).toBe(true));
    expect(await settled(run.done)).toBe(false);
    state.release();
    await expect(run.done).rejects.toEqual(code("cancelled"));
    // What the stopped command printed is not sent on, and nothing queued runs.
    for (const reply of [await first, await second]) {
      expect(reply.result).toMatchObject({ success: false, contentItems: [{ text: "The request has ended" }] });
    }
    expect(calls).toEqual([["long"]]);
  });

  it("finish a signed-out run only after its running command has stopped", async () => {
    const who = member();
    const vm = await signedIn(who);
    const { guest, calls, state } = busy(who.share);
    const run = await running(vm, guest, who);
    void vm.codex.tool(run.threadId, "run_command", { argv: ["long"] });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const revoked = revokeLogin(who);
    await vi.waitFor(() => expect(state.asked).toBe(true));
    expect(await settled(run.done)).toBe(false);
    state.release();
    await expect(run.done).rejects.toEqual(code("signed_out"));
    await revoked;
  });

  it("stop the running command when the reader stops early", async () => {
    const who = member();
    const vm = await signedIn(who);
    const { guest, calls, state } = busy(who.share);
    const iterator = runProvider(guest, who, "x", never())[Symbol.asyncIterator]();
    const first = iterator.next();
    await vi.waitFor(() => expect(vm.codex.methods()).toContain("turn/start"));
    await new Promise((resolve) => setImmediate(resolve));
    vm.codex.say("thread-1", "partial");
    await first;
    void vm.codex.tool("thread-1", "run_command", { argv: ["long"] });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const stopped = iterator.return!();
    await vi.waitFor(() => expect(state.asked).toBe(true));
    expect(await settled(stopped)).toBe(false);
    state.release();
    await stopped;
  });

  it("keep a reply whose turn ends in the same read as it starts", async () => {
    const who = member();
    const vm = await signedIn(who);
    vm.codex.burst = (threadId) => [
      { method: "item/agentMessage/delta", params: { threadId, delta: "all " } },
      { method: "item/agentMessage/delta", params: { threadId, delta: "at once" } },
      { method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed" } } },
    ];
    const chunks: string[] = [];
    for await (const chunk of runProvider(project(who.share).guest, who, "hello", never())) chunks.push(chunk);
    expect(chunks).toEqual(["all ", "at once"]);
    expect(vm.codex.methods()).not.toContain("turn/interrupt");
  });

  it("stop only the turn of a cancelled run whose reader has stopped asking", async () => {
    const who = member();
    const vm = await signedIn(who);
    vm.codex.holding.add("turn/interrupt");
    const controller = new AbortController();
    const stalled = runProvider(project(who.share).guest, who, "one", controller.signal)[Symbol.asyncIterator]();
    const first = stalled.next();
    await vi.waitFor(() => expect(vm.codex.methods()).toContain("turn/start"));
    await new Promise((resolve) => setImmediate(resolve));
    const other = await running(vm, project(who.share).guest, who);
    vm.codex.say("thread-1", "partial");
    expect((await first).value).toBe("partial");
    controller.abort();
    await vi.waitFor(() => expect(vm.codex.sent("turn/interrupt")).toEqual([{ threadId: "thread-1", turnId: "turn-1" }]));
    // Still subscribed until the CLI has answered the interrupt.
    await new Promise((resolve) => setImmediate(resolve));
    expect(vm.codex.methods()).not.toContain("thread/unsubscribe");
    vm.codex.release("turn/interrupt");
    await vi.waitFor(() => expect(vm.codex.sent("thread/unsubscribe")).toEqual([{ threadId: "thread-1" }]));
    vm.codex.say("thread-2", "still going");
    vm.codex.finish("thread-2");
    await other.done;
    expect(other.chunks).toEqual(["still going"]);
    await expect(stalled.next()).rejects.toEqual(code("cancelled"));
    expect(vm.codex.sent("turn/interrupt")).toHaveLength(1);
  });

  it("interrupt before letting go of a turn that is still being started", async () => {
    const who = member();
    const vm = await signedIn(who);
    vm.codex.holding.add("turn/start");
    vm.codex.holding.add("turn/interrupt");
    const controller = new AbortController();
    const run = await running(vm, project(who.share).guest, who, controller.signal);
    controller.abort();
    await expect(run.done).rejects.toEqual(code("cancelled"));
    expect(vm.codex.methods()).not.toContain("thread/unsubscribe");
    vm.codex.release("turn/start");
    await vi.waitFor(() => expect(vm.codex.methods()).toContain("turn/interrupt"));
    expect(vm.codex.methods()).not.toContain("thread/unsubscribe");
    vm.codex.release("turn/interrupt");
    await vi.waitFor(() => expect(vm.codex.methods()).toContain("thread/unsubscribe"));
  });

  it("let go of a thread that arrives after the run was cancelled", async () => {
    const who = member();
    const vm = await signedIn(who);
    vm.codex.holding.add("thread/start");
    const controller = new AbortController();
    const reading = runProvider(project(who.share).guest, who, "x", controller.signal)[Symbol.asyncIterator]().next();
    await vi.waitFor(() => expect(vm.codex.methods()).toContain("thread/start"));
    controller.abort();
    await expect(reading).rejects.toEqual(code("cancelled"));
    vm.codex.release("thread/start");
    await vi.waitFor(() => expect(vm.codex.sent("thread/unsubscribe")).toEqual([{ threadId: "thread-1" }]));
    expect(vm.codex.methods()).not.toContain("turn/start");
  });

  it("interrupt the turn when the reader stops early", async () => {
    const who = member();
    const vm = await signedIn(who);
    const iterator = runProvider(project(who.share).guest, who, "x", never())[Symbol.asyncIterator]();
    const first = iterator.next();
    await vi.waitFor(() => expect(vm.codex.methods()).toContain("turn/start"));
    await new Promise((resolve) => setImmediate(resolve));
    vm.codex.say("thread-1", "partial");
    expect((await first).value).toBe("partial");
    await iterator.return!();
    expect(vm.codex.methods()).toContain("turn/interrupt");
  });

  it("never let an old run sign out a later sign-in", async () => {
    const who = member();
    const vm = await signedIn(who);
    const iterator = runProvider(project(who.share).guest, who, "x", never())[Symbol.asyncIterator]();
    const first = iterator.next();
    await vi.waitFor(() => expect(vm.codex.methods()).toContain("turn/start"));
    await new Promise((resolve) => setImmediate(resolve));
    vm.codex.say("thread-1", "partial");
    await first;
    // The reader is away while the member signs out and in again.
    await revokeLogin(who);
    const later = await signedIn(who);
    await expect(iterator.next()).rejects.toEqual(code("signed_out"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(later.closed).toBe(false);
  });

  it("yield nothing more once the member is signed out", async () => {
    const who = member();
    const vm = await signedIn(who);
    const run = await running(vm, project(who.share).guest, who);
    const revoked = revokeLogin(who);
    vm.codex.say(run.threadId, "after");
    await expect(run.done).rejects.toEqual(code("signed_out"));
    await revoked;
    expect(run.chunks).toEqual([]);
  });
});
