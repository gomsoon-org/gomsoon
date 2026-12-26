/**
 * Cancelling a running step in real VMs: only that step ends, and what it wrote
 * stays. Opt in with GOMSOON_TEST_GUEST=1 after a desktop build. The network
 * and the provider CLI are stand-ins; nothing leaves this Mac.
 */
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CodexRpc } from "./codex-rpc.js";
import { allowDestination, type Network } from "./egress.js";
import { configureGuest } from "./guest-policy.js";
import { configureGuestRuntime, openGuest, type Guest } from "./guest.js";
import type { ProviderSession } from "./login.js";
import { runProvider } from "./provider.js";

const stand = vi.hoisted(() => ({ session: undefined as unknown }));
vi.mock("./login.js", () => ({ providerSession: () => stand.session }));

let pushed = 0;
// A server that never stops sending, for the one destination a test approves.
const flood: Network = {
  lookup: async (host) => (host === "flood.example" ? ["93.184.216.34"] : []),
  connect: () => new Duplex({
    read() {
      pushed += 65536;
      this.push(Buffer.alloc(65536));
    },
    write: (_chunk, _encoding, done) => done(),
  }),
  secure: () => { throw new Error("No route"); },
};

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
/** What a promise settles to, or a plain answer if it has not after a while. */
const within = <T>(promise: Promise<T>) => Promise.race([promise, pause(15_000).then(() => "still running")]);

// Leaves a marker and a detached writer behind, then stays.
const long = "echo before > marker; " +
  'setsid sh -c "while :; do echo x >> ticks; sleep 0.1; done" & echo started; sleep 600; echo after > marker';

async function project(share: string) {
  const guest = await openGuest(share + "-run", "default");
  await configureGuest(guest, share);
  return guest;
}

async function run(guest: Guest, argv: string[]) {
  const printed: Buffer[] = [];
  const code = await guest.exec(argv, { output: (chunk) => printed.push(chunk) });
  return [code, Buffer.concat(printed).toString()] as const;
}

/** The marker is as the step left it, and its writer is not running any more. */
async function kept(guest: Guest, into: string) {
  const [code, printed] = await run(guest, ["sh", "-c", "cat marker; wc -l < ticks; sleep 1; wc -l < ticks"]);
  const [marker, before, after] = printed.split("\n");
  expect([code, marker]).toEqual([0, "before"]);
  expect(Number(before)).toBeGreaterThan(0);
  expect(after).toBe(before);
  await guest.collect(into);
  expect(await readFile(join(into, "marker"), "utf8")).toBe("before\n");
  expect((await readFile(join(into, "ticks"), "utf8")).split("\n").length - 1).toBe(Number(before));
}

describe.runIf(process.env.GOMSOON_TEST_GUEST === "1")("cancelling a step in a real VM", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "team-cancel-"));
    const desktop = fileURLToPath(new URL("../../../desktop", import.meta.url));
    // The overlay comes from the sources, so no earlier build of it is trusted.
    const { bootArchive } = await import(new URL("../../../desktop/scripts/boot-archive.mjs", import.meta.url).href);
    const resources = join(root, "resources");
    await mkdir(resources);
    await copyFile(join(desktop, "dist/native/team/TeamGuest"), join(resources, "TeamGuest"));
    for (const name of ["image-manifest.json", "build-image.sh"]) {
      await copyFile(join(desktop, "native/team", name), join(resources, name));
    }
    await writeFile(join(resources, "boot.cpio"), bootArchive());
    configureGuestRuntime({ resources, cache: join(root, "cache"), packaged: false, network: flood });
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("ends only that step, keeps what it wrote and leaves other runs alone", async () => {
    const guest = await project("cancel-share");
    const other = await project("other-share");
    try {
      const unrelated = run(other, ["sh", "-c", "sleep 8; echo done > other; cat other"]);
      unrelated.catch(() => {});
      let cancel!: () => void;
      const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
      let started!: () => void;
      const ready = new Promise<void>((resolve) => { started = resolve; });
      const step = guest.exec(["sh", "-c", long], { cancel: cancelled, output: () => started() });
      step.catch(() => {});
      await ready;
      await pause(1_000);
      cancel();
      expect(await within(step)).toBe(130);
      await kept(guest, await mkdtemp(join(root, "result-")));
      // The command held no end of the step's own pipe.
      expect(await run(guest, ["sh", "-c", "[ -e /proc/self/fd/3 ] && echo holds || echo none"]))
        .toEqual([0, "none\n"]);
      // A stop that already fired does not reach the steps after it.
      expect(await run(guest, ["sh", "-c", "sleep 2; echo next"])).toEqual([0, "next\n"]);
      expect(await unrelated).toEqual([0, "done\n"]);
    } finally {
      await guest.close();
      await other.close();
    }
  }, 300_000);

  it("ends a step whose unread connection holds back the control port", async () => {
    const guest = await project("flood-share");
    try {
      await allowDestination("flood-share", "https://flood.example", true);
      const script = `(async () => {
        const net = require("net"), tls = require("tls"), fs = require("fs"), { Duplex } = require("stream");
        const hello = await new Promise((resolve) => {
          const socket = new Duplex({ read() {}, write(chunk, encoding, done) { resolve(chunk); done(); } });
          tls.connect({ socket, servername: "flood.example" }).on("error", () => {});
        });
        const proxy = new URL(process.env.HTTPS_PROXY);
        const key = Buffer.from(proxy.username + ":" + proxy.password).toString("base64");
        const socket = net.connect(Number(proxy.port), proxy.hostname, () => socket.write(
          "CONNECT flood.example:443 HTTP/1.1\\r\\nHost: flood.example:443\\r\\nProxy-Authorization: Basic " + key +
          "\\r\\n\\r\\n"));
        socket.on("error", () => {});
        socket.once("data", (answer) => {
          socket.pause();
          socket.write(hello);
          fs.writeFileSync("marker", "before\\n");
          process.stdout.write(String(answer).slice(0, 12));
        });
        setInterval(() => {}, 1000);
      })()`;
      let cancel!: () => void;
      const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
      let started!: (answer: string) => void;
      const ready = new Promise<string>((resolve) => { started = resolve; });
      const step = guest.exec(["node", "-e", script], { cancel: cancelled, output: (chunk) => started(String(chunk)) });
      step.catch(() => {});
      expect(await within(ready)).toBe("HTTP/1.1 200");
      await pause(3_000);
      const held = pushed;
      await pause(1_000);
      // The host can send no more: nothing is reading the control port.
      expect(held).toBeGreaterThan(0);
      expect(pushed).toBe(held);
      cancel();
      expect(await within(step)).toBe(130);
      expect(await run(guest, ["cat", "marker"])).toEqual([0, "before\n"]);
    } finally {
      await guest.close();
    }
  }, 300_000);

  it.each(["cancelled", "signed_out"])("ends the step of a %s run before the run ends", async (how) => {
    const share = "run-" + how.replace("_", "-");
    const guest = await project(share);
    try {
      const sent: string[] = [];
      let revoke = () => {};
      const rpc = new CodexRpc(async (text) => {
        const message = JSON.parse(text);
        sent.push(message.method ?? "reply");
        const say = (value: object) => queueMicrotask(() => rpc.receive(JSON.stringify(value) + "\n"));
        if (message.method === "thread/start") {
          say({ id: message.id, result: { isolatedDynamicTools: true, instructionSources: [], thread: { id: "t" } } });
        } else if (message.method === "turn/start") {
          say({ id: message.id, result: { turn: { id: "u" } } });
          say({ id: "call", method: "item/tool/call",
            params: { threadId: "t", tool: "run_command", arguments: { argv: ["sh", "-c", long] } } });
        } else if (message.method) say({ id: message.id, result: {} });
      });
      stand.session = {
        rpc, track: (cancel: () => void) => { revoke = cancel; return () => {}; }, expire: () => {},
      } satisfies ProviderSession;
      let started!: () => void;
      const ready = new Promise<void>((resolve) => { started = resolve; });
      const exec = guest.exec;
      guest.exec = (argv, io) => exec(argv, {
        ...io, output: (chunk) => { started(); io?.output?.(chunk); },
      });
      const controller = new AbortController();
      const reading = (async () => {
        for await (const chunk of runProvider(guest, { share, member: "a", provider: "codex" }, "work", controller.signal)) {
          throw new Error("Unexpected reply " + chunk);
        }
      })();
      const outcome = reading.then(() => "completed", (error) => error.code as string);
      await ready;
      await pause(1_000);
      if (how === "cancelled") controller.abort();
      else revoke();
      expect(await within(outcome)).toBe(how);
      guest.exec = exec;
      // The step has settled: the VM takes the next operation at once.
      await kept(guest, await mkdtemp(join(root, "result-")));
      expect(sent).toContain("turn/interrupt");
    } finally {
      await guest.close();
    }
  }, 300_000);
});
