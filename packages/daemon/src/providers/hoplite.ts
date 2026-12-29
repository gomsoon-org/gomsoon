import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isRecord } from "./launch-config.js";
import { withLocalBin } from "./mistral-vibe.js";

export const HOPLITE_ID = "hoplite";
export const HOPLITE_NAME = "Hoplite";
/** Marks a launch whose turns follow a run in Hoplite's cloud. */
export const HOPLITE_TRANSPORT = "hoplite";

export const HOPLITE_INSTALL_HINT =
  "Install the Hoplite CLI on the host (hoplite was not found on PATH or in ~/.local/bin). " +
  "Install with `npm i -g @usehoplite/cli` or `brew install usehoplite/tap/hoplite`.";
export const HOPLITE_SIGN_IN_HINT =
  "Hoplite is not signed in on the host. Run `hoplite login` in a terminal there, then try again.";

/** JSON-RPC code for a thread that is gone, or that this sign-in or project cannot open. */
export const HOPLITE_THREAD_NOT_FOUND = -32002;

/** Where the host keeps its sign-in, and which project it uses. Sessions never read an API key. */
const SETUP_VARIABLES = ["XDG_CONFIG_HOME", "HOPLITE_BASE_URL", "HOPLITE_PROJECT_ID"];

export function isHopliteCommand(executable: string, args: readonly string[]): boolean {
  return ["hoplite", "hplt"].includes(basename(executable)) && args[0] === "acp";
}

/**
 * Signed out, the CLI opens a browser on the host and waits for it, even for a message from a phone.
 * `none` stops that. `NO_BROWSER` does not: it moves the sign-in to a process that outlives the CLI.
 */
export function hopliteEnv(env: Record<string, string>, base: NodeJS.ProcessEnv): Record<string, string> {
  const { NO_BROWSER: _, ...saved } = env;
  const setup: Record<string, string> = {};
  for (const name of SETUP_VARIABLES) {
    const value = base[name];
    if (value) setup[name] = value;
  }
  return withLocalBin({ ...setup, ...saved, HOPLITE_BROWSER: "none" });
}

/**
 * Reads the CLI's stderr for a missing sign-in, which it reports nowhere else: the request that needs
 * the sign-in gets no answer. Nothing of the output is passed on.
 */
export function watchHopliteSignIn(onMissing: () => void): (chunk: string | Buffer) => void {
  let tail = "";
  return (chunk) => {
    tail += chunk.toString();
    if (/not signed in to hoplite|signing in to hoplite/i.test(tail)) onMissing();
    // Enough for a notice that is still arriving.
    tail = tail.slice(-23);
  };
}

/**
 * The end of what the CLI wrote before it exited, to follow the exit status. Only for an agent without
 * saved secrets, which the output could repeat.
 */
export function hopliteExitReason(stderr: string): string {
  const lines = stripVTControlCharacters(stderr).split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length ? `: ${lines.slice(-5).join("\n").slice(-1_000)}` : "";
}

export function isMissingHopliteProject(message: string): boolean {
  return /no hoplite project/i.test(message);
}

/** Hoplite's own fields on a protocol object. */
function hopliteMeta(value: unknown): Record<string, unknown> {
  const meta = isRecord(value) ? value["_meta"] : undefined;
  return isRecord(meta) && isRecord(meta["hoplite"]) ? meta["hoplite"] : {};
}

export interface HopliteThread {
  url?: string;
  /** The run that is going now. */
  activeRun?: string;
  /** How the latest run ended: `completed`, `failed` or `cancelled`. */
  lastRun?: string;
}

/** What `session/new` and `session/load` say about the thread. */
export function hopliteThread(response: unknown): HopliteThread {
  const { threadUrl, activeRun, lastRun } = hopliteMeta(response);
  return {
    ...(typeof threadUrl === "string" ? { url: threadUrl } : {}),
    ...(isRecord(activeRun) ? { activeRun: String(activeRun["runId"]) } : {}),
    ...(isRecord(lastRun) ? { lastRun: String(lastRun["status"]) } : {}),
  };
}

/** Collects what `session/load` replays: the last message in the thread and the answer to it. */
export class HopliteReplay {
  private messageId = "";
  answer = "";

  read(update: Record<string, unknown>): void {
    if (update["sessionUpdate"] === "user_message_chunk") {
      this.messageId = String(hopliteMeta(update)["messageId"] ?? "");
      this.answer = "";
    } else if (update["sessionUpdate"] === "agent_message_chunk") {
      const text = isRecord(update["content"]) ? update["content"]["text"] : undefined;
      if (typeof text === "string") this.answer += text;
    }
  }

  /** Whether the last message is one of these. Its ID ends with the one that the client gave it. */
  endsWithOneOf(clientMessageIds: readonly string[]): boolean {
    return clientMessageIds.some((id) => this.messageId.endsWith(`_${id}`));
  }
}

/** The response that a prompt would have had, for a run that this process did not start. */
export function hopliteRunEnd(status: unknown, failure?: unknown): Record<string, unknown> | null {
  if (status === "completed") return { stopReason: "end_turn" };
  if (status === "cancelled") return { stopReason: "cancelled" };
  return status === "failed" ? { stopReason: "refusal", _meta: { hoplite: { failure } } } : null;
}

/**
 * The text of an agent's question, which Hoplite sends as a permission request with one "allow" option
 * per answer. Allowing it would pick an answer, so the question is shown and stays open in Hoplite.
 */
export function hopliteQuestion(toolCall: Record<string, unknown>, url?: string): string | null {
  const { question } = hopliteMeta(toolCall);
  if (!isRecord(question)) return null;
  const text = (Array.isArray(toolCall["content"]) ? toolCall["content"] : [])
    .map((block) => (isRecord(block) && isRecord(block["content"]) ? block["content"]["text"] : undefined))
    .find((value) => typeof value === "string");
  // With several questions, only the title says which one this is.
  const count = /\(\d+\/\d+\)/.exec(String(toolCall["title"] ?? ""))?.[0];
  return [
    ...(count ? [count] : []),
    typeof text === "string"
      ? text.replace(/\n*Skip declines the question\.\s*$/, "")
      : `${String(question["prompt"] ?? "The agent has a question.")}\n\nAnswer in Hoplite${url ? `: ${url}` : "."}`,
  ].join(" ");
}

/** Why a run failed. Hoplite answers its prompt normally, with `refusal` as the reason it stopped. */
export function hopliteRunFailure(response: unknown): string | null {
  if (!isRecord(response) || response["stopReason"] !== "refusal") return null;
  const { failure } = hopliteMeta(response);
  const parts = isRecord(failure)
    ? [failure["title"], failure["message"]].filter((part) => typeof part === "string" && part)
    : [];
  return parts.length ? parts.join(": ") : "The Hoplite run failed.";
}
