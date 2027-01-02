/** Shared HTTP client, exit codes, and formatting helpers for the `gomsoon` CLI. */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_TIMEOUT = 124;

export interface CliIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  error: (line: string) => void;
  stdin?: () => Promise<string>;
  signal?: AbortSignal;
}

const STILL_WORKING = "Gomsoon is still working on this. Run `gomsoon plugin list` in a while.";
const NOT_RUNNING = "Gomsoon is not running. Open the app and try again.";

interface CliErrorOptions {
  code?: string;
  exitCode?: number;
  details?: Record<string, unknown>;
}

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options: CliErrorOptions = {}) {
    super(message);
    this.code = options.code ?? "cli_error";
    this.exitCode = options.exitCode ?? EXIT_ERROR;
    this.details = options.details;
  }
}

/** Keeps a value on one line, stripping control and bidi characters. */
export function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
}

export function isHelpFlag(arg: string | undefined): boolean {
  return arg === "--help" || arg === "-h";
}

/** Checks flags only before a `--` positional separator. */
export function hasFlagBeforeSeparator(args: string[], predicate: (arg: string) => boolean): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (predicate(arg)) return true;
  }
  return false;
}

export function hasGroupHelp(command: string | undefined, rest: string[]): boolean {
  return isHelpFlag(command) || command === "help" || (Boolean(command) && hasFlagBeforeSeparator(rest, isHelpFlag));
}

export function emitUsage(io: CliIo, usageText: string, args: string[]): number {
  if (hasFlagBeforeSeparator(args, (arg) => arg === "--json")) {
    io.error(JSON.stringify({ error: "usage", message: usageText }));
  } else {
    io.error(usageText);
  }
  return EXIT_USAGE;
}

/** Parses a positive timeout duration such as `500ms`, `30s`, `2m`, `1h`, or plain seconds `30`. */
export function parseDurationMs(raw: string): number | null {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i.exec(raw.trim());
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = (match[2] ?? "s").toLowerCase();
  const multiplier = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  const ms = Math.round(value * multiplier);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

export function emitError(io: CliIo, error: unknown, json: boolean): number {
  if (error instanceof CliError) {
    if (json) {
      io.error(
        JSON.stringify({
          error: error.code,
          message: error.message,
          ...(error.details ?? {}),
        }),
      );
    } else {
      io.error(oneLine(error.message));
    }
    return error.exitCode;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (json) {
    io.error(JSON.stringify({ error: "cli_error", message }));
  } else {
    io.error(oneLine(message));
  }
  return EXIT_ERROR;
}

export function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

export async function call<T>(
  io: CliIo,
  path: string,
  method = "GET",
  body?: unknown,
  timeoutSignal?: AbortSignal,
): Promise<T> {
  const signal = combineSignals(io.signal, timeoutSignal);
  const response = await fetch(`http://127.0.0.1:${await port(io.env)}${path}`, {
    method,
    signal,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  }).catch((error: unknown) => {
    if (timeoutSignal?.aborted) {
      throw new CliError("Timed out waiting for turn completion.", {
        code: "timeout",
        exitCode: EXIT_TIMEOUT,
      });
    }
    if (io.signal?.aborted) {
      throw new CliError("Operation aborted.", { code: "aborted", exitCode: EXIT_ERROR });
    }
    // A long build outlasts how long fetch waits for an answer; the daemon carries on with it.
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    throw new CliError(cause === "UND_ERR_HEADERS_TIMEOUT" ? STILL_WORKING : NOT_RUNNING, {
      code: cause === "UND_ERR_HEADERS_TIMEOUT" ? "headers_timeout" : "daemon_unreachable",
    });
  });
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const code = typeof answer["error"] === "string" ? answer["error"] : `http_${response.status}`;
    const message =
      typeof answer["message"] === "string"
        ? answer["message"]
        : `The daemon answered ${response.status}`;
    const details: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(answer)) {
      if (key !== "error" && key !== "message") details[key] = value;
    }
    throw new CliError(message, {
      code,
      exitCode: EXIT_ERROR,
      ...(Object.keys(details).length ? { details } : {}),
    });
  }
  return answer as T;
}

/** The daemon writes the port it got next to its other files. */
async function port(env: NodeJS.ProcessEnv): Promise<number> {
  if (env["GOMSOON_PORT"]) return Number(env["GOMSOON_PORT"]);
  const home = env["GOMSOON_HOME"] || join(homedir(), ".gomsoon");
  try {
    const saved = JSON.parse(await readFile(join(home, "daemon.json"), "utf8")) as { port: number };
    return saved.port;
  } catch {
    throw new CliError(NOT_RUNNING, { code: "daemon_unreachable" });
  }
}
