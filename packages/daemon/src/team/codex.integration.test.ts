/**
 * The pinned official CLI, without any account. Two opt-in groups:
 *
 * GOMSOON_TEST_GUEST=1 boots it in real VMs. Its network is replaced by one
 * that records each lookup and answers none, so nothing leaves this Mac.
 *
 * GOMSOON_TEST_CODEX_BIN=<the Linux app-server binary> additionally drives it
 * in an offline container against a stand-in model, with its tools running in a
 * real project VM. Only the sign-in itself is simulated there.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CodexRpc } from "./codex-rpc.js";
import { Egress, type Network } from "./egress.js";
import { configureGuest, configureProviderGuest } from "./guest-policy.js";
import { configureGuestRuntime, openGuest, startCli, type CliEvents } from "./guest.js";
import { login, revokeLogin, watchLogin, type LoginEvent } from "./login.js";
import { providerOrigins } from "./network.js";
import { runProvider } from "./provider.js";

// Set only by the container group, which stands in for the sign-in VM.
const stand = vi.hoisted(() => ({ guest: undefined as undefined | (() => unknown) }));
vi.mock("./guest.js", async (original) => {
  const actual = await original<typeof import("./guest.js")>();
  return {
    ...actual,
    openGuest: (run: string, image: string) =>
      stand.guest && image === "codex" ? stand.guest() : actual.openGuest(run, image),
    startCli: (guest: any, events: CliEvents) => guest.attach ? guest.attach(events) : actual.startCli(guest, events),
    guestEgress: (guest: any) => guest.attach ? guest.egress : actual.guestEgress(guest),
  };
});

const enabled = process.env.GOMSOON_TEST_GUEST === "1";
const binary = process.env.GOMSOON_TEST_CODEX_BIN;
const asked: string[] = [];
const unreachable: Network = {
  lookup: async (host) => { asked.push(host); return []; },
  connect: () => { throw new Error("No route"); },
  secure: () => { throw new Error("No route"); },
};

function useStandIn() {
  const exits: Promise<number | null>[] = [];
  const seen: string[] = [];
  stand.guest = () => {
    const egress = new Egress(async () => {});
    let child: ReturnType<typeof spawn> | undefined;
    return {
      egress,
      attach(events: CliEvents) {
        child = spawn("docker", ["run", "--rm", "-i", "--network", "none",
          "-v", binary + ":/opt/codex-app-server:ro",
          "node:24-slim", "node", "--input-type=module", "-e", standInModel], { stdio: ["pipe", "pipe", "ignore"] });
        exits.push(new Promise((resolve) => child!.on("exit", resolve)));
        const asking = new Map<number, string>();
        const lines = createInterface({ input: child.stdout! });
        // Notes each answer by what it answers, in the order both sides spoke.
        lines.on("line", (line) => {
          const message = JSON.parse(line);
          const method = message.method === undefined && asking.get(message.id);
          if (method) seen.push((message.error ? "refused " : "answered ") + method);
          events.data(line + "\n");
        });
        child.stdout!.on("close", () => events.end());
        return {
          write: async (text: string) => {
            const message = JSON.parse(text);
            if (message.id !== undefined && message.method) {
              asking.set(message.id, message.method);
              seen.push("asked " + message.method);
            }
            // No account exists here: these two answers are the only simulated ones.
            const answer = (result: object) =>
              queueMicrotask(() => events.data(JSON.stringify({ id: message.id, result }) + "\n"));
            if (message.method === "account/login/start") {
              answer({ type: "chatgptDeviceCode", loginId: "l", userCode: "ABCD-12345",
                verificationUrl: "https://auth.openai.com/codex/device" });
              setImmediate(() => events.data(JSON.stringify(
                { method: "account/login/completed", params: { loginId: "l", success: true } }) + "\n"));
            } else if (message.method === "account/read") {
              answer({ account: { type: "chatgpt", email: null, planType: "free" }, requiresOpenaiAuth: true });
            } else if (message.method !== "account/logout") {
              child!.stdin!.write(text);
            } else {
              answer({});
            }
          },
        };
      },
      // Ending its input is how the CLI, and then the container, ends.
      async close() {
        child?.stdin?.end();
        egress.close();
      },
    };
  };
  return Object.assign(exits, { seen });
}

describe.runIf(enabled)("pinned provider CLI", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "team-codex-"));
    const script = fileURLToPath(new URL("../../../desktop/scripts/boot-archive.mjs", import.meta.url));
    const resources = execFileSync(process.execPath,
      [script, join(root, "resources"), process.env.GOMSOON_TEST_GUEST_RESOURCES ?? ""], { encoding: "utf8" }).trim();
    configureGuestRuntime({ resources, cache: join(root, "cache"), packaged: false, network: unreachable });
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("gives a project command its input and returns its output", async () => {
    const guest = await openGuest("io-run", "default");
    try {
      await configureGuest(guest, "io-share");
      const run = async (argv: string[], input?: Buffer) => {
        const printed: Buffer[] = [];
        const code = await guest.exec(argv, { input, output: (chunk) => printed.push(chunk) });
        return [code, Buffer.concat(printed).toString()];
      };
      expect(await run(["sh", "-c", "cat; echo to-error >&2; exit 4"], Buffer.from("given\n")))
        .toEqual([4, "given\nto-error\n"]);
      const large = await run(["node", "-e", "process.stdout.write('x'.repeat(3000000))"]);
      expect([large[0], (large[1] as string).length]).toEqual([0, 3_000_000]);
      // The largest input a command takes, as a large file write sends it.
      expect(await run(["wc", "-c"], Buffer.alloc(4 * 1024 * 1024, "a"))).toEqual([0, "4194304\n"]);
      // A writer left behind ends with its step, and does not hold the output open.
      expect(await run(["sh", "-c", "sleep 30 & echo done"])).toEqual([0, "done\n"]);
      expect(await guest.exec(["true"])).toBe(0);
    } finally {
      await guest.close();
    }
  }, 300_000);

  it("boots unmodified in a sign-in VM and accepts a thread without built-in tools", async () => {
    const guest = await openGuest("cli-run", "codex");
    try {
      await configureProviderGuest(guest, "cli-share", "codex");
      await expect(guest.exec(["true"])).rejects.toThrow(/provider/i);
      let cli: { write(text: string): Promise<void> } | undefined;
      const rpc = new CodexRpc(async (text) => cli!.write(text));
      cli = await startCli(guest, { data: (text) => rpc.receive(text), end: () => rpc.end() });
      const hello = await rpc.request("initialize", {
        clientInfo: { name: "gomsoon", version: "0.1.0" }, capabilities: { experimentalApi: true },
      });
      expect(hello.userAgent).toContain("/0.179.0 ");
      expect(hello.platformOs).toBe("linux");
      rpc.notify("initialized", {});
      expect((await rpc.request("account/read", { refreshToken: false })).account).toBeNull();
      const thread = await rpc.request("thread/start", {
        isolatedDynamicTools: true, ephemeral: true, environments: [], sandbox: "read-only", approvalPolicy: "never",
        baseInstructions: "base", developerInstructions: "developer", dynamicTools: [],
      });
      expect(thread.isolatedDynamicTools).toBe(true);
      expect(thread.instructionSources).toEqual([]);
    } finally {
      await guest.close();
    }
  }, 600_000);

  it("fails a sign-in closed when the provider cannot be reached", async () => {
    const who = { share: "offline-share", member: "a", provider: "codex" };
    const events: LoginEvent[] = [];
    watchLogin(who, (event) => events.push(event));
    asked.length = 0;
    expect(await login(who)).toBe("unavailable");
    expect(events).toEqual([{ state: "unavailable" }]);
    // The CLI used the gateway, and only the provider's own hosts were even looked up.
    expect(asked).toContain("auth.openai.com");
    for (const name of asked) expect(providerOrigins.codex).toContain("https://" + name);
  }, 600_000);

  describe.runIf(!!binary)("with a stand-in model", () => {
    afterAll(() => { stand.guest = undefined; });

    it("runs each tool of an isolated turn in the project VM", async () => {
      const exits = useStandIn();
      const who = { share: "tool-share", member: "a", provider: "codex" };
      const project = await openGuest("tool-run", "default");
      const result = await mkdtemp(join(root, "result-"));
      try {
        await configureGuest(project, who.share);
        expect(await login(who)).toBe("ready");
        let text = "";
        // Taken from a request object, so nothing ever aborts it.
        for await (const chunk of
          runProvider(project, who, "write a file and check it", new Request("http://localhost").signal)) text += chunk;
        expect(JSON.parse(text)).toEqual({
          offered: ["run_command", "read_file", "write_file", "install_packages"],
          outputs: [
            "Written",
            "exit 0\nLinux\nfrom the model\n",
            "from the model\n",
            "unsupported call: shell_command",
            "unsupported call: apply_patch",
          ],
        });
        await project.collect(result);
        expect(await readFile(join(result, "notes/model.txt"), "utf8")).toBe("from the model\n");
      } finally {
        await revokeLogin(who);
        await project.close();
      }
      expect(await Promise.all(exits)).toEqual([0]);
    }, 600_000);

    it("answers the interrupt of a turn whose tool is running, then lets it go", async () => {
      const exits = useStandIn();
      const who = { share: "stop-share", member: "a", provider: "codex" };
      const project = await openGuest("stop-run", "default");
      try {
        await configureGuest(project, who.share);
        expect(await login(who)).toBe("ready");
        let started!: () => void;
        const running = new Promise<void>((resolve) => { started = resolve; });
        const exec = project.exec;
        project.exec = (argv, io) => exec(argv, { ...io, output: (chunk) => { started(); io?.output?.(chunk); } });
        // Taken from a request object, so nothing ever aborts it.
        const run = runProvider(project, who, "wait for me", new Request("http://localhost").signal);
        const reply = run[Symbol.asyncIterator]();
        expect((await reply.next()).value).toBe("starting");
        await running;
        // The reader stops early while the command is still running.
        await reply.return!();
        project.exec = exec;
        expect(await project.exec(["true"])).toBe(0);
        await vi.waitFor(() => expect(exits.seen).toContain("answered thread/unsubscribe"));
        const order = exits.seen.filter((entry) => /interrupt|unsubscribe/.test(entry));
        expect(order).toEqual([
          "asked turn/interrupt", "answered turn/interrupt", "asked thread/unsubscribe", "answered thread/unsubscribe",
        ]);
      } finally {
        await revokeLogin(who);
        await project.close();
      }
      expect(await Promise.all(exits)).toEqual([0]);
    }, 600_000);
  });
});

// Runs in the container: a model server on loopback that asks for one tool after
// another, including built-in ones, then reports what it was offered and got.
const standInModel = `
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
const calls = [
  ["write_file", { path: "notes/model.txt", content: "from the model\\n" }],
  ["run_command", { argv: ["sh", "-c", "uname; cat notes/model.txt"] }],
  ["read_file", { path: "notes/model.txt" }],
  ["shell_command", { command: "id" }],
  ["apply_patch", { input: "*** Begin Patch" }],
];
let step = 0;
const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk)).on("end", () => {
    if (!request.url.endsWith("/responses")) return response.writeHead(404).end();
    const { input, tools = [] } = JSON.parse(body);
    const events = [];
    // A second scenario: say something, then start a command that stays.
    if (JSON.stringify(input).includes("wait for me")) {
      const message = { type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text: "starting" }] };
      events.push({ type: "response.output_item.added", item: { ...message, content: [{ type: "output_text", text: "" }] } },
        { type: "response.output_text.delta", delta: "starting", item_id: "m", output_index: 0, content_index: 0 },
        { type: "response.output_item.done", item: message },
        { type: "response.output_item.done", item: { type: "function_call", call_id: "stay", name: "run_command",
          arguments: JSON.stringify({ argv: ["sh", "-c", "echo going; sleep 600"] }) } },
        { type: "response.completed", response: { id: "w", usage } });
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) response.write("event: " + event.type + "\\ndata: " + JSON.stringify(event) + "\\n\\n");
      return response.end();
    }
    const call = calls[step++];
    if (call) {
      events.push({ type: "response.output_item.done",
        item: { type: "function_call", call_id: "call-" + step, name: call[0], arguments: JSON.stringify(call[1]) } });
    } else {
      const declared = [...tools, ...input.filter((item) => item.type === "additional_tools").flatMap((item) => item.tools)];
      const offered = declared.flatMap((tool) => tool.type === "namespace" ? tool.tools : [tool]).map((tool) => tool.name ?? tool.type);
      const outputs = input.filter((item) => item.type === "function_call_output").map((item) => item.output)
        .map((output) => typeof output === "string" ? output : output.map((part) => part.text).join(""));
      const text = JSON.stringify({ offered, outputs });
      const message = { type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text }] };
      events.push({ type: "response.output_item.added", item: { ...message, content: [{ type: "output_text", text: "" }] } },
        { type: "response.output_text.delta", delta: text, item_id: "m", output_index: 0, content_index: 0 },
        { type: "response.output_item.done", item: message });
    }
    events.push({ type: "response.completed", response: { id: "r" + step, usage } });
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) response.write("event: " + event.type + "\\ndata: " + JSON.stringify(event) + "\\n\\n");
    response.end();
  });
});
server.listen(0, "127.0.0.1", () => {
  mkdirSync("/provider/codex", { recursive: true });
  const settings = [
    'model_provider="stand"', 'model_providers.stand.name="stand"', 'model_providers.stand.wire_api="responses"',
    'model_providers.stand.base_url="http://127.0.0.1:' + server.address().port + '/v1"',
    "analytics.enabled=false", "check_for_update_on_startup=false",
  ];
  const cli = spawn("/opt/codex-app-server", settings.flatMap((setting) => ["-c", setting]), {
    cwd: "/provider", stdio: ["inherit", "inherit", "ignore"],
    env: { PATH: "/usr/bin:/bin", HOME: "/provider", CODEX_HOME: "/provider/codex" },
  });
  cli.on("exit", (status) => { server.close(); process.exitCode = status ?? 1; });
});
`;
