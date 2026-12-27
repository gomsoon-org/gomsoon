import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import * as pty from "node-pty";
import { NdjsonProcessClient } from "../providers/ndjson-rpc.js";
import { formatAgyVerificationError, isAgyVerificationRequired } from "../providers/antigravity.js";
import type { ProviderLaunchSpec } from "../providers/types.js";
import { ensureNodePtySpawnHelperExecutable } from "../terminal/pty-manager.js";
import { agyLimits, codexLimits, terminalLimits, type Reading } from "./readings.js";

export class UsageProbeAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageProbeAuthError";
  }
}

export async function probe(spec: ProviderLaunchSpec, signal: AbortSignal): Promise<Reading[]> {
  signal.throwIfAborted();
  const { provider, command, env, args } = spec;
  const cwd = homedir();
  if (provider === "codex") {
    const client = new NdjsonProcessClient({ provider, command, args, env, cwd });
    try {
      await client.request("initialize", { clientInfo: { name: "gomsoon", version: "0.1.0" } }, { signal });
      client.notify("initialized", {});
      return codexLimits(await client.request("account/rateLimits/read", {}, { signal }));
    } finally {
      await client.close();
    }
  }
  if (provider === "antigravity") {
    const argv = [...args];
    const i = argv.lastIndexOf("acp");
    if (i < 0 || argv[i + 1] !== "--stdio") return [];
    // usage rejects ACP-only flags. Account isolation is supplied by HOME and --no-server.
    argv.splice(i, argv.length - i, "usage", "--json");
    try {
      const { stdout } = await promisify(execFile)(command, argv, { cwd, env, signal, timeout: 12000 });
      return agyLimits(JSON.parse(stdout));
    } catch (error) {
      const detail = [
        error instanceof Error ? error.message : String(error),
        typeof (error as { stdout?: unknown })?.stdout === "string" ? (error as { stdout: string }).stdout : "",
        typeof (error as { stderr?: unknown })?.stderr === "string" ? (error as { stderr: string }).stderr : "",
      ].join("\n");
      if (isAgyVerificationRequired(detail)) {
        throw new UsageProbeAuthError(formatAgyVerificationError(detail));
      }
      throw error;
    }
  }

  ensureNodePtySpawnHelperExecutable();
  const argv =
    provider === "claude"
      ? [...args, "--safe-mode"]
      : args.filter((a) => !["--acp", "--experimental-acp"].includes(a));
  return new Promise((resolve) => {
    const term = pty.spawn(command, argv, {
      cwd,
      env: { ...env, TERM: "xterm-256color" },
      cols: 140,
      rows: 52,
    });
    let screen = "";
    let sent = false;
    let ended = false;
    let submit: NodeJS.Timeout | undefined;
    let settle: NodeJS.Timeout | undefined;
    function finish() {
      if (ended) return;
      ended = true;
      signal.removeEventListener("abort", finish);
      clearTimeout(submit);
      clearTimeout(settle);
      try {
        term.kill();
      } catch {
        /* already exited */
      }
      resolve(
        sent && !signal.aborted ? terminalLimits(provider as "claude" | "gemini", screen, Date.now()) : [],
      );
    }
    term.onExit(finish);
    signal.addEventListener("abort", finish, { once: true });
    term.onData((chunk) => {
      if (ended) return;
      screen += chunk;
      if (screen.length > 512000 || /trust this|trust the files|sign in to|login required/i.test(screen))
        return finish();
      if (
        !sent &&
        (provider === "claude" ? /shortcuts|❯/ : /Type your message|Type a message/i).test(screen)
      ) {
        sent = true;
        screen = "";
        term.write(provider === "claude" ? "/usage" : "/model");
        submit = setTimeout(() => {
          try {
            term.write("\r");
          } catch {
            finish();
          }
        }, 500);
      } else if (sent && terminalLimits(provider as "claude" | "gemini", screen, Date.now()).length) {
        settle ??= setTimeout(finish, 850);
      }
    });
  });
}
