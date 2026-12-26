import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { guestEnv, prepareImage, verifyHelper, type GuestRuntime } from "./guest-image.js";

export interface Guest {
  exec(argv: string[]): Promise<number>;
  close(): Promise<void>;
}

let runtime: GuestRuntime | undefined;

/** Installed once by the desktop host, never from a workspace or client request. */
export function configureGuestRuntime(options: GuestRuntime) {
  runtime = { ...options };
}

export function guestAction(supported: boolean, signed: boolean, ready: boolean): "start" | "blocked" {
  return supported && signed && ready ? "start" : "blocked";
}

function commandFrame(argv: string[]) {
  if (!Array.isArray(argv) || !argv[0] || argv.length > 1024 ||
      argv.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("Invalid guest command");
  }
  if (["xcodebuild", "xcrun"].includes(basename(argv[0]).toLowerCase())) {
    throw new Error("Shared tasks cannot run macOS tools");
  }
  const bytes = Buffer.from(argv.join("\0") + "\0");
  if (bytes.length > 65536) throw new Error("Guest command too large");
  return bytes.toString("base64") + "\n";
}

async function start(helper: string, boot: string): Promise<Guest> {
  const child = spawn(helper, [join(boot, "kernel"), join(boot, "initramfs")], {
    env: guestEnv, stdio: ["pipe", "pipe", "ignore", "pipe"],
  });
  // Reject launch errors directly, even when no pipes or close event follow.
  await once(child, "spawn");
  const input = child.stdin!;
  const output = child.stdout!;
  const lifetime = child.stdio[3]!;
  let closed = false;
  let buffer = "";
  let pending: { resolve: (line: string) => void; reject: (error: Error) => void } | undefined;

  let finish!: (exited: boolean) => void;
  const stopped = new Promise<boolean>((resolve) => { finish = resolve; });
  let deadline: NodeJS.Timeout | undefined;

  function stop(error: Error) {
    if (closed) return;
    closed = true;
    // The helper watches FD 3 off the VM queue and has its own shorter deadline.
    deadline = setTimeout(() => {
      child.unref();
      output.destroy();
      finish(false);
    }, 5_000);
    deadline.unref();
    lifetime.destroy();
    input.destroy();
    pending?.reject(error);
    pending = undefined;
  }

  child.once("close", () => {
    stop(new Error("Linux guest stopped"));
    clearTimeout(deadline);
    finish(true);
  });
  for (const stream of [child, input, output, lifetime]) stream.on("error", stop);
  output.setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    if (!pending || buffer.length > 32) return stop(new Error("Invalid guest response"));
    if (!buffer.endsWith("\n")) return;
    const waiter = pending;
    pending = undefined;
    waiter.resolve(buffer.slice(0, -1));
    buffer = "";
  });

  async function exchange(frame?: string) {
    if (closed) throw new Error("Guest is closed");
    if (pending) throw new Error("Guest is busy");
    const timer = setTimeout(() => stop(new Error("Guest timed out")), frame ? 30 * 60_000 : 30_000);
    try {
      const response = await new Promise<string>((resolve, reject) => {
        pending = { resolve, reject };
        if (frame) input.write(frame);
      });
      if (!frame && response === "READY") return 0;
      const status = frame && /^EXIT ([0-9]{1,3})$/.exec(response);
      if (status && Number(status[1]) <= 255) return Number(status[1]);
      const error = new Error("Invalid guest response");
      stop(error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    await exchange();
  } catch (error) {
    await stopped;
    throw error;
  }
  return {
    async exec(argv) { return exchange(commandFrame(argv)); },
    async close() {
      stop(new Error("Guest is closed"));
      if (!(await stopped)) throw new Error("Guest shutdown timed out");
    },
  };
}

/** The only selectable image is a host-owned, pinned profile. */
export async function openGuest(runId: string, image: string): Promise<Guest> {
  if (image !== "default") throw new Error("Unknown guest image");
  if (typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runId)) throw new Error("Invalid guest run");
  const host = runtime;
  if (process.platform !== "darwin" || !host) throw new Error("Linux guest unavailable");
  const helper = join(host.resources, "TeamGuest");
  const signed = await verifyHelper(host, helper).catch(() => false);
  if (!signed) throw new Error("Invalid guest helper signature or entitlement");
  const check = await promisify(execFile)(helper, ["--check"], { env: guestEnv }).catch(() => undefined);
  const arch = check?.stdout.trim();
  const supported = arch === "arm64" || arch === "x64";
  const prepared = supported ? await prepareImage(host, arch) : undefined;
  if (guestAction(supported, signed, !!prepared) === "blocked" || !prepared) {
    throw new Error("Linux guest unavailable");
  }
  let guest: Guest | undefined;
  try {
    guest = await start(helper, prepared.boot);
    return guest;
  } finally {
    await prepared.cleanup().catch(async (error) => {
      await guest?.close();
      throw error;
    });
  }
}
