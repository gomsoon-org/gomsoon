/** How each provider CLI is given the agent tools server for one turn. */
import { readFile } from "node:fs/promises";
import { isSensitiveEnvEntry } from "@gomsoon/protocol";
import { sanitizeMcpServersObject } from "../accounts/isolation.js";
import { isRecord } from "../providers/launch-config.js";

export const AGENT_TOOLS_SERVER = "gomsoon";
const TOKEN_ENV = "GOMSOON_MCP_TOKEN";

export interface AgentToolsConnection {
  url: string;
  token: string;
  /** Ends the token. Called when the turn is over. */
  close(): void;
}

/** The token travels in the environment, never in the arguments, which other users can list. */
export function withToolToken(
  env: Record<string, string>,
  connection: AgentToolsConnection | null | undefined,
): Record<string, string> {
  const next = { ...env };
  // A daemon started from inside an agent must not pass that agent's token on.
  delete next[TOKEN_ENV];
  if (connection) next[TOKEN_ENV] = connection.token;
  return next;
}

const SECRET_QUERY = /[?&][^=&]*(?:key|token|secret|auth|password|sig)[^=&]*=/i;

/** A secret in the arguments cannot be cut out without breaking the server. */
function hasSecretArgument(server: unknown): boolean {
  if (!isRecord(server) || !Array.isArray(server["args"])) return false;
  const args = server["args"].map(String);
  return args.some((arg, index) => {
    const flag = /^--?([\w-]+)(?:=(.*))?$/.exec(arg);
    if (!flag) return SECRET_QUERY.test(arg) || isSensitiveEnvEntry("argument", arg);
    const value = flag[2] ?? args[index + 1];
    if (value === undefined || value.startsWith("-")) return false;
    return SECRET_QUERY.test(value) || isSensitiveEnvEntry(flag[1]!.replaceAll("-", "_"), value);
  });
}

/**
 * The user's own servers from `~/.claude.json`, for every folder and for this one. An additional
 * account does not read that file because it has its own config folder. Secrets are removed by the
 * same rule as the other copied settings, and a server with one in its arguments is left out.
 */
export async function readUserClaudeMcpServers(
  configPath: string,
  cwd: string,
): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(configPath, "utf8"));
    if (!isRecord(parsed)) return {};
    const projects = isRecord(parsed["projects"]) ? parsed["projects"] : {};
    const project = isRecord(projects[cwd]) ? projects[cwd] : {};
    const servers = {
      ...sanitizeMcpServersObject(parsed["mcpServers"]),
      ...sanitizeMcpServersObject(project["mcpServers"]),
    };
    return Object.fromEntries(
      Object.entries(servers).filter(([, server]) => !hasSecretArgument(server)),
    );
  } catch {
    return {};
  }
}

/** `--mcp-config` adds to the servers Claude already loads. */
export function claudeMcpArgs(
  connection: AgentToolsConnection | null | undefined,
  userServers: Record<string, unknown> = {},
): string[] {
  const mcpServers: Record<string, unknown> = { ...userServers };
  if (connection) {
    mcpServers[AGENT_TOOLS_SERVER] = {
      type: "http",
      url: connection.url,
      headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
    };
  }
  if (Object.keys(mcpServers).length === 0) return [];
  const args = ["--mcp-config", JSON.stringify({ mcpServers })];
  // The daemon asks the user itself, so Claude must not ask a second time.
  if (connection) args.push("--allowedTools", `mcp__${AGENT_TOOLS_SERVER}`);
  return args;
}

function codexServer(connection: AgentToolsConnection): Record<string, string | number> {
  return {
    url: connection.url,
    bearer_token_env_var: TOKEN_ENV,
    default_tools_approval_mode: "approve",
    // A call may wait for the user's answer in ask or auto mode.
    tool_timeout_sec: 3_600,
  };
}

/** A dotted key adds one server and leaves the user's `mcp_servers` table in place. */
export function codexThreadConfig(
  connection: AgentToolsConnection | null | undefined,
): Record<string, unknown> {
  return connection ? { [`mcp_servers.${AGENT_TOOLS_SERVER}`]: codexServer(connection) } : {};
}

export function codexExecArgs(connection: AgentToolsConnection | null | undefined): string[] {
  if (!connection) return [];
  return Object.entries(codexServer(connection)).flatMap(([key, value]) => [
    "-c",
    `mcp_servers.${AGENT_TOOLS_SERVER}.${key}=${JSON.stringify(value)}`,
  ]);
}

/** `mcpServers` for ACP `session/new` and `session/load`, if the CLI can reach HTTP servers. */
export function acpMcpServers(
  connection: AgentToolsConnection | null | undefined,
  agentCapabilities: unknown,
): unknown[] {
  const http =
    isRecord(agentCapabilities) &&
    isRecord(agentCapabilities["mcpCapabilities"]) &&
    agentCapabilities["mcpCapabilities"]["http"] === true;
  if (!connection) return [];
  if (!http) {
    console.warn("This CLI cannot reach HTTP MCP servers, so it gets no agent tools");
    return [];
  }
  return [
    {
      type: "http",
      name: AGENT_TOOLS_SERVER,
      url: connection.url,
      headers: [{ name: "Authorization", value: `Bearer ${connection.token}` }],
    },
  ];
}

/**
 * The MCP server an ACP permission request is about, or null for any other tool. Read from the
 * fields the CLI fills in itself, never from the title, which can hold the agent's own text.
 */
export function acpRequestedMcpServer(
  provider: "gemini" | "antigravity",
  toolCall: Record<string, unknown>,
): string | null {
  const read = (value: unknown, key: string) => (isRecord(value) ? value[key] : undefined);
  let server: unknown;
  if (provider === "gemini") {
    server = read(read(read(toolCall["_meta"], "gemini-cli"), "mcp"), "server_name");
  } else if (toolCall["name"] === "call_mcp_tool") {
    server = read(toolCall["args"], "ServerName");
  }
  return typeof server === "string" ? server : null;
}
