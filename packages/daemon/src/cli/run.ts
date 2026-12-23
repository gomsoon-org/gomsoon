/** The `gomsoon` command: a thin client of the daemon on this computer. */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Schedule, ScheduleSummary } from "@gomsoon/protocol";

export interface CliIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  error: (line: string) => void;
}

const USAGE = [
  "Usage:",
  "  gomsoon schedule list",
  "  gomsoon schedule run-once <id>",
].join("\n");
const NOT_RUNNING = "Gomsoon is not running. Open the app and try again.";

class CliError extends Error {}

/** Returns the exit code: 0 done, 1 failed, 2 wrong usage. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [group, command, id, ...rest] = argv;
  const listing = command === "list" && id === undefined;
  const starting = command === "run-once" && id !== undefined && rest.length === 0;
  if (group !== "schedule" || (!listing && !starting)) {
    io.error(USAGE);
    return 2;
  }
  try {
    if (listing) {
      const { schedules } = await call<{ schedules: ScheduleSummary[] }>(io, "/api/schedules");
      if (!schedules.length) io.out("No schedules.");
      for (const schedule of schedules) {
        const { id, status, cron, timeZone, lastRun } = schedule;
        const last = lastRun
          ? `  (last run ${lastRun.status}${lastRun.error ? `: ${oneLine(lastRun.error)}` : ""})`
          : "";
        const fields = [id, status, cron, timeZone, title(schedule)].map(oneLine);
        io.out(fields.join("  ") + last);
      }
      return 0;
    }
    const { schedule } = await call<{ schedule: Schedule }>(
      io,
      `/api/schedules/${encodeURIComponent(id!)}/run`,
      "POST",
    );
    io.out(`Started "${title(schedule)}" (run ${schedule.runs.at(-1)!.id}).`);
    return 0;
  } catch (error) {
    io.error(oneLine(error instanceof CliError ? error.message : String(error)));
    return 1;
  }
}

/** Keeps a schedule on one line, whatever its name or error holds. */
function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
}

function title(schedule: { name: string | null; prompt: string }): string {
  return oneLine(schedule.name ?? schedule.prompt.split("\n", 1)[0]!).slice(0, 60);
}

async function call<T>(io: CliIo, path: string, method = "GET"): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${await port(io.env)}${path}`, {
    method,
  }).catch(() => {
    throw new CliError(NOT_RUNNING);
  });
  const body = (await response.json().catch(() => ({}))) as { message?: string };
  if (!response.ok) throw new CliError(body.message ?? `The daemon answered ${response.status}`);
  return body as T;
}

/** The daemon writes the port it got next to its other files. */
async function port(env: NodeJS.ProcessEnv): Promise<number> {
  if (env["GOMSOON_PORT"]) return Number(env["GOMSOON_PORT"]);
  const home = env["GOMSOON_HOME"] || join(homedir(), ".gomsoon");
  try {
    const saved = JSON.parse(await readFile(join(home, "daemon.json"), "utf8")) as { port: number };
    return saved.port;
  } catch {
    throw new CliError(NOT_RUNNING);
  }
}
