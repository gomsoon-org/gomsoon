import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import { Egress, type Grant, type Network, type StreamMessage } from "./egress.js";
import { resultWriter, sourceFrames, type FileFrame, type ResultLink } from "./guest-files.js";
import { guestEnv, prepareImage, verifyHelper, type GuestRuntime } from "./guest-image.js";

export interface CommandIo {
  /** Newly observed reads of regular files from the staged project, never command output. */
  readFiles?(paths: string[]): void;
  /** What the command reads on standard input. */
  input?: Buffer;
  /** Receives what it prints, standard output and error together. */
  output?(chunk: Buffer): void;
  /**
   * Ends this command, and only this one, once it settles. What the command
   * wrote stays, and the guest is free again when `exec` has answered.
   */
  cancel?: Promise<unknown>;
}

export interface CliEvents {
  data(text: string): void;
  /** The CLI or its guest is gone. Called once. */
  end(): void;
}

export interface Guest {
  /** Runs a task command, with command rights only. */
  exec(argv: string[], io?: CommandIo): Promise<number>;
  /** Installs the locked dependencies; their scripts run without registry access. */
  install(io?: Pick<CommandIo, "output" | "cancel">): Promise<number>;
  /** Copies a prefiltered private tree into the empty work folder. */
  stage(root: string): Promise<void>;
  /**
   * Writes the work folder, without dependencies, into an empty private folder.
   * Links are not written; they are returned, and one that leaves the folder
   * by name alone.
   */
  collect(root: string): Promise<ResultLink[]>;
  close(): Promise<void>;
}

const gateways = new WeakMap<Guest, Egress>();
const launchers = new WeakMap<Guest, (events: CliEvents) => Promise<{ write(text: string): Promise<void> }>>();

export function guestEgress(guest: Guest): Egress {
  const egress = gateways.get(guest);
  if (!egress) throw new Error("Unknown or closed guest");
  return egress;
}

/**
 * Starts the provider's own CLI on a guest reserved for it, relaying its
 * standard streams. The program and its arguments are fixed inside the guest.
 */
export async function startCli(guest: Guest, events: CliEvents) {
  const launch = launchers.get(guest);
  if (!launch) throw new Error("Unknown or closed guest");
  return launch(events);
}

let runtime: GuestRuntime | undefined;

/** Installed once by the desktop host, never from a workspace or client request. */
export function configureGuestRuntime(options: GuestRuntime) {
  runtime = { ...options };
}

export function guestAction(supported: boolean, signed: boolean, ready: boolean): "start" | "blocked" {
  return supported && signed && ready ? "start" : "blocked";
}

function checkCommand(argv: string[]) {
  if (!Array.isArray(argv) || !argv[0] || argv.length > 1024 ||
      argv.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("Invalid guest command");
  }
  if (["xcodebuild", "xcrun"].includes(basename(argv[0]).toLowerCase())) {
    throw new Error("Shared tasks cannot run macOS tools");
  }
  if (Buffer.byteLength(argv.join("\0")) >= 65536) throw new Error("Guest command too large");
}

const maxInput = 4 * 1024 * 1024;
// Comfortably above one frame: 64 KiB of arguments or of relayed bytes.
const maxLine = 1024 * 1024;
type Message = { t: string; [key: string]: unknown };
type Reply<T> = { done: T } | undefined;

async function start(helper: string, boot: string, network?: Network): Promise<Guest> {
  const child = spawn(helper, [join(boot, "kernel"), join(boot, "initramfs")], {
    env: guestEnv, stdio: ["pipe", "pipe", "ignore", "pipe", "pipe"],
  });
  // Reject launch errors directly, even when no pipes or close event follow.
  await once(child, "spawn");
  const input = child.stdin!;
  const output = child.stdout!;
  const lifetime = child.stdio[3]!;
  // Stops of single commands. The guest reads it apart from the control port.
  const stops = child.stdio[4] as Writable;
  let steps = 0;
  let closed = false;
  let exited = false;
  let cli: CliEvents | undefined;
  let cliEnded = false;
  let ready = false;
  let busy = false;
  let paused = false;
  let buffer = "";
  const sources = new Set<string>();
  let staged: string[] = [];
  let pending: { receive(message: Message | "READY"): Promise<void> | void; reject(error: Error): void } | undefined;

  const send = (message: StreamMessage | FileFrame | Message) => new Promise<void>((resolve, reject) => {
    if (closed) return reject(new Error("Guest is closed"));
    input.write(JSON.stringify(message) + "\n", (error) => (error ? reject(error) : resolve()));
  });
  const egress = new Egress(send, network);

  let finish!: (exited: boolean) => void;
  const stopped = new Promise<boolean>((resolve) => { finish = resolve; });
  let deadline: NodeJS.Timeout | undefined;

  function stop(error: Error) {
    if (closed) return;
    closed = true;
    egress.close();
    // The helper watches FD 3 off the VM queue and has its own shorter deadline.
    deadline = setTimeout(() => {
      child.unref();
      output.destroy();
      finish(false);
    }, 5_000);
    deadline.unref();
    lifetime.destroy();
    input.destroy();
    stops.destroy();
    output.resume();
    pending?.reject(error);
    pending = undefined;
    endCli();
  }
  const invalid = () => stop(new Error("Invalid guest response"));
  function endCli() {
    if (!cli || cliEnded) return;
    cliEnded = true;
    cli.end();
  }

  child.once("close", () => {
    exited = true;
    stop(new Error("Linux guest stopped"));
    clearTimeout(deadline);
    finish(true);
  });
  for (const stream of [child, input, output, lifetime, stops]) stream.on("error", stop);

  /** Handles one line from the guest; a returned promise holds back the next. */
  function accept(line: string): Promise<void> | void {
    if (!ready) {
      if (line !== "READY" || !pending) return invalid();
      ready = true;
      return pending.receive("READY");
    }
    try {
      const message = JSON.parse(line) as Message;
      if (["open", "data", "eof", "close"].includes(message.t)) return egress.receive(message as unknown as StreamMessage);
      if (message.t === "cli-out" && cli && typeof message.data === "string") return cli.data(message.data);
      if (message.t === "cli-exit" && cli) return endCli();
      if (!pending) return invalid();
      return pending.receive(message);
    } catch {
      invalid();
    }
  }

  function drain() {
    let end: number;
    while (!closed && !paused && (end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      const wait = accept(line);
      if (!wait) continue;
      paused = true;
      output.pause();
      void wait.then(() => {
        paused = false;
        output.resume();
        drain();
      });
    }
    if (!paused && buffer.length > maxLine) invalid();
  }
  output.setEncoding("utf8").on("data", (chunk) => {
    if (closed) return;
    buffer += chunk;
    drain();
  });

  /** One request at a time, answered by the messages that onMessage accepts. */
  async function ask<T>(
    timeout: number,
    onMessage: (message: Message | "READY") => Reply<T> | Promise<Reply<T>>,
    begin?: () => Promise<void>,
  ): Promise<T> {
    if (closed) throw new Error("Guest is closed");
    const timer = setTimeout(() => stop(new Error("Guest timed out")), timeout);
    try {
      return await new Promise<T>((resolve, reject) => {
        const settle = (reply: Reply<T>) => {
          if (!reply) return;
          pending = undefined;
          resolve(reply.done);
        };
        const fail = (error: Error) => {
          pending = undefined;
          reject(error);
        };
        pending = {
          reject: fail,
          receive(message) {
            try {
              const reply = onMessage(message);
              if (reply instanceof Promise) return reply.then(settle, fail);
              settle(reply);
            } catch (error) {
              fail(error as Error);
            }
          },
        };
        begin?.().catch(stop);
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** A guest answering out of turn is no longer trusted and is stopped. */
  function unexpected(): never {
    const error = new Error("Invalid guest response");
    stop(error);
    throw error;
  }
  const refused = (message: Message) => new Error("Guest refused: " + String(message.message).slice(0, 300));

  /** One project operation at a time, on a VM that is then only for the project. */
  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (closed) throw new Error("Guest is closed");
    egress.claimProject();
    if (busy) throw new Error("Guest is busy");
    busy = true;
    try {
      return await work();
    } finally {
      busy = false;
    }
  }

  async function run(argv: string[], grant: Grant, io: CommandIo = {}): Promise<number> {
    checkCommand(argv);
    if (io.input && io.input.length > maxInput) throw new Error("Guest input too large");
    const token = egress.grant(grant);
    const step = ++steps;
    let over = false;
    try {
      return await ask<number>(30 * 60_000, (message) => {
        if (message !== "READY" && message.t === "survivors") {
          // Powering off the VM is the only cleanup: close its lifetime pipe.
          const error = new Error("Guest processes survived their step");
          stop(error);
          throw error;
        }
        if (message !== "READY" && message.t === "out" && io.output && typeof message.data === "string") {
          io.output(Buffer.from(message.data, "base64"));
          return undefined;
        }
        if (message === "READY" || message.t !== "exit") return unexpected();
        if (message.reads !== undefined) {
          const reads = message.reads;
          if (!io.readFiles || !Array.isArray(reads) || reads.length > staged.length ||
              reads.some((index, at) => !Number.isInteger(index) || index < 0 || index >= staged.length ||
                (at > 0 && index <= reads[at - 1]))) return unexpected();
          io.readFiles(reads.map(index => staged[index]!));
        }
        const code = message.code as number;
        return Number.isInteger(code) && code >= 0 && code <= 255 ? { done: code } : unexpected();
      }, () => {
        const sent = send({
          t: "exec", step, argv, token, input: io.input?.toString("base64"), capture: io.output !== undefined, observe: !!io.readFiles,
        });
        // Only ever for this step, and not once it has ended.
        void io.cancel?.then(() => {
          if (over || closed) return;
          // Its connections go first; then the guest ends its processes.
          egress.revoke(token);
          stops.write(JSON.stringify({ t: "stop", step }) + "\n");
        }, () => {});
        return sent;
      });
    } finally {
      over = true;
      // Whatever this step still had open ends with it.
      egress.revoke(token);
    }
  }

  async function launch(events: CliEvents) {
    if (closed) throw new Error("Guest is closed");
    if (cli) throw new Error("The provider CLI has already started");
    // The role decides: only a guest reserved for this provider gets a token.
    const token = egress.grant({ kind: "provider", provider: "codex" });
    cli = events;
    await ask<true>(60_000, (message) =>
      message !== "READY" && message.t === "cli-started" ? { done: true } : unexpected(),
    () => send({ t: "cli", token }));
    return { write: (data: string) => send({ t: "cli-in", data }) };
  }

  try {
    // The first boot unpacks the toolchain, which takes a few seconds.
    await ask<true>(60_000, () => ({ done: true }));
  } catch (error) {
    await stopped;
    throw error;
  }

  const guest: Guest = {
    exec: (argv, io) => exclusive(async () => run(argv, { kind: "command" }, io)),
    install: (io = {}) => exclusive(async () => {
      let stopped = false;
      void io.cancel?.then(() => { stopped = true; }, () => {});
      const npm = [
        "npm", "ci", "--no-audit", "--no-fund", "--registry=http://registry.npmjs.org/",
        "--replace-registry-host=npmjs", "--cache=/tmp/npm-" + randomUUID(), "--git=/bin/false",
      ];
      // First fetch with every script off, then install again offline as an
      // ordinary command, which is when the scripts run.
      const fetched = await run([...npm, "--ignore-scripts"], { kind: "install" }, io);
      // A stop can arrive just as the download ends: no script is started after it.
      if (fetched || stopped) return fetched || 130;
      return run([...npm, "--offline"], { kind: "command" }, io);
    }),
    stage: (root) => exclusive(async () => {
      const frames = await sourceFrames(root);
      const paths: string[] = [];
      // Remembered before anything is sent: results must never land on any of them.
      sources.add(await realpath(root));
      await ask<true>(10 * 60_000, (message) => {
        if (message !== "READY" && message.t === "staged") return { done: true };
        if (message !== "READY" && message.t === "error") throw refused(message);
        return unexpected();
      }, async () => {
        await send({ t: "stage-start" });
        for await (const frame of frames) {
          if (frame.t === "file") paths.push(frame.path);
          await send(frame);
        }
        await send({ t: "stage-end" });
      });
      staged = paths;
    }),
    collect: (root) => exclusive(async () => {
      const writer = await resultWriter(root, ...sources);
      let failure: Error | undefined;
      let written = Promise.resolve();
      try {
        await ask<true>(10 * 60_000, (message) => {
          if (message === "READY") return unexpected();
          if (message.t === "error") throw failure ?? refused(message);
          if (message.t === "collected") {
            if (failure) throw failure;
            return { done: true };
          }
          if (!["dir", "file", "link", "unsupported", "chunk"].includes(message.t)) return unexpected();
          // After a refused entry the rest is read and dropped, so that the
          // guest and the host stay in step.
          written = written.then(async () => {
            if (!failure) await writer.add(message as unknown as FileFrame);
          }).catch((error: Error) => { failure = error; });
          return written.then(() => undefined);
        }, () => send({ t: "collect" }));
        await writer.finish();
        return writer.links;
      } catch (error) {
        await written;
        await writer.abort();
        throw error;
      }
    }),
    async close() {
      stop(new Error("Guest is closed"));
      gateways.delete(guest);
      launchers.delete(guest);
      // A helper that missed the deadline may have left since: closing again then succeeds.
      if (!(await stopped) && !exited) throw new Error("Guest shutdown timed out");
    },
  };
  gateways.set(guest, egress);
  launchers.set(guest, launch);
  return guest;
}

/** The only selectable images are host-owned, pinned profiles. */
export async function openGuest(runId: string, image: string): Promise<Guest> {
  // "codex" is the default image with that provider's pinned CLI added.
  if (image !== "default" && image !== "codex") throw new Error("Unknown guest image");
  if (typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runId)) throw new Error("Invalid guest run");
  const host = runtime;
  if (process.platform !== "darwin" || !host) throw new Error("Linux guest unavailable");
  const helper = join(host.resources, "TeamGuest");
  const signed = await verifyHelper(host, helper).catch(() => false);
  if (!signed) throw new Error("Invalid guest helper signature or entitlement");
  const check = await promisify(execFile)(helper, ["--check"], { env: guestEnv }).catch(() => undefined);
  const arch = check?.stdout.trim();
  const supported = arch === "arm64" || arch === "x64";
  const prepared = supported ? await prepareImage(host, arch, image === "codex" ? "codex" : undefined) : undefined;
  if (guestAction(supported, signed, !!prepared) === "blocked" || !prepared) {
    throw new Error("Linux guest unavailable");
  }
  let guest: Guest | undefined;
  try {
    guest = await start(helper, prepared.boot, host.network);
    return guest;
  } finally {
    await prepared.cleanup().catch(async (error) => {
      await guest?.close();
      throw error;
    });
  }
}
