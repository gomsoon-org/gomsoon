/** Agents the user adds to this Mac, run over the Agent Client Protocol. */
import { validateEnvKey } from "../settings/validation";

export interface CustomAgent {
  id: string;
  revision: number;
  name: string;
  executable: string;
  args: string[];
  /** A null value is a saved secret that the daemon does not send back. */
  env: Record<string, string | null>;
  enabled: boolean;
}

export type CustomAgentInput = Omit<CustomAgent, "id" | "revision"> & {
  /** Both left out for a new agent. */
  id?: string;
  revision?: number;

};

export interface EnvRow {
  key: string;
  value: string;
  /** The saved value, null for a masked secret. Missing for a variable that is not saved yet. */
  saved?: string | null;
}

export interface AgentDraft {
  name: string;
  executable: string;
  /** One argument per line. */
  args: string;
  env: EnvRow[];
}

export interface AgentDraftErrors {
  name?: string;
  executable?: string;
  env?: string;
}

export function draftOf(agent?: CustomAgent): AgentDraft {
  return {
    name: agent?.name ?? "",
    executable: agent?.executable ?? "",
    args: agent?.args.join("\n") ?? "",
    env: Object.entries(agent?.env ?? {}).map(([key, saved]) => ({ key, value: saved ?? "", saved })),
  };
}

const isBlankRow = (row: EnvRow) => row.saved === undefined && !row.key.trim() && !row.value;
const rowKey = (row: EnvRow) => (row.saved === undefined ? row.key.trim() : row.key);

export function validateAgentDraft(draft: AgentDraft): AgentDraftErrors {
  const errors: AgentDraftErrors = {};
  if (!draft.name.trim()) errors.name = "Name is required";
  if (!draft.executable.trim()) errors.executable = "Executable is required";
  const seen = new Set<string>();
  for (const row of draft.env) {
    if (isBlankRow(row)) continue;
    const key = rowKey(row);
    // A saved name was accepted by the daemon already.
    const invalid = row.saved === undefined ? validateEnvKey(key) : null;
    if (invalid) errors.env = invalid;
    else if (seen.has(key)) errors.env = `${key} is listed twice`;
    seen.add(key);
  }
  return errors;
}

/** The request for a draft, over the agent it was opened from. */
export function agentInput(draft: AgentDraft, base?: CustomAgent): CustomAgentInput {
  return {
    ...(base ? { id: base.id, revision: base.revision } : {}),
    name: draft.name.trim(),
    executable: draft.executable === base?.executable ? base.executable : draft.executable.trim(),
    // Untouched arguments are sent as they were: lines cannot express a blank or two-line argument.
    args:
      base && draft.args === base.args.join("\n")
        ? base.args
        : draft.args.split("\n").filter((arg) => arg !== ""),
    env: Object.fromEntries(
      draft.env
        .filter((row) => !isBlankRow(row))
        .map((row) => [rowKey(row), row.saved === null && !row.value ? null : row.value]),
    ),
    enabled: base?.enabled ?? true,
  };
}

/** Earlier chats continue with whatever these two name, so changing them needs consent. */
export function changesCommand(input: CustomAgentInput, base: CustomAgent): boolean {
  return (
    input.executable !== base.executable ||
    input.args.length !== base.args.length ||
    input.args.some((arg, index) => arg !== base.args[index])
  );
}
