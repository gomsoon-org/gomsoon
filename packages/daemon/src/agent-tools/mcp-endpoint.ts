/**
 * The agent tools as an MCP server over Streamable HTTP: one request per POST and no server-side
 * sessions. The caller of this module has already refused anything but a direct local request.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { isRecord } from "../providers/launch-config.js";
import { AgentToolError, type AgentToolRegistry, type ToolContext } from "./registry.js";

const MAX_BODY_BYTES = 1024 * 1024;
const KEEPALIVE_MS = 15_000;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = [
  "Tools from Gomsoon, the app running this chat, for working with other agents.",
  "After reading an assigned issue, call set_session_title with ticket=true and the issue ID followed by its exact title.",
  "For multi-turn or multi-step work, call set_session_goal automatically to keep the session goal and plan up to date, and call clear_session_goal once the task is finished or no longer relevant.",
  "After create_agent or send_agent_message, end your turn: you get a new message when that agent",
  "finishes, fails, or needs permission. Do not poll while you wait.",
].join(" ");

export interface McpEndpointOptions {
  registry: AgentToolRegistry;
  authenticate: (token: string) => ToolContext | null;
  serverVersion: string;
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Buffer);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, body === undefined ? {} : { "content-type": "application/json" });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

export function createMcpEndpoint(options: McpEndpointOptions) {
  const { registry } = options;

  const callTool = async (params: Record<string, unknown>, context: ToolContext) => {
    const name = typeof params["name"] === "string" ? params["name"] : "";
    try {
      const result = await registry.call(name, params["arguments"], context);
      // Text is passed as it is; anything else as JSON.
      const text = typeof result === "string" ? result : JSON.stringify(result ?? {});
      return { content: [{ type: "text", text }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const text = err instanceof AgentToolError ? message : `${name} failed: ${message}`;
      return { content: [{ type: "text", text }], isError: true };
    }
  };

  const resultFor = async (
    method: string,
    params: Record<string, unknown>,
    context: ToolContext,
  ): Promise<unknown> => {
    switch (method) {
      case "initialize": {
        const requested = params["protocolVersion"];
        return {
          protocolVersion:
            typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested)
              ? requested
              : PROTOCOL_VERSIONS[1],
          capabilities: { tools: {} },
          serverInfo: { name: "gomsoon", version: options.serverVersion },
          instructions: INSTRUCTIONS,
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: registry.list() };
      case "tools/call":
        return callTool(params, context);
      default:
        return undefined;
    }
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const header = req.headers.authorization ?? "";
    const authenticate = () =>
      header.startsWith("Bearer ") ? options.authenticate(header.slice(7)) : null;
    if (!authenticate()) return send(res, 401, { error: "invalid_token" });
    // No server-initiated stream and no sessions, so only POST means anything.
    if (req.method !== "POST") return send(res, 405);

    const raw = await readBody(req);
    if (raw === null) return send(res, 413, { error: "payload_too_large" });
    // The turn may have ended while the body was still arriving.
    const context = authenticate();
    if (!context) return send(res, 401, { error: "invalid_token" });
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return send(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }
    if (!isRecord(message) || typeof message["method"] !== "string") {
      return send(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid request" },
      });
    }
    const id = message["id"];
    if (id === undefined || id === null) return send(res, 202);
    const method = message["method"];
    const params = isRecord(message["params"]) ? message["params"] : {};
    const reply = (result: unknown) =>
      result === undefined
        ? { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }
        : { jsonrpc: "2.0", id, result };

    // A tool call can wait for the user, so keep the connection busy until the answer is ready.
    if (method === "tools/call" && (req.headers.accept ?? "").includes("text/event-stream")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      const keepalive = setInterval(() => res.write(": waiting\n\n"), KEEPALIVE_MS);
      try {
        const result = await resultFor(method, params, context);
        res.end(`event: message\ndata: ${JSON.stringify(reply(result))}\n\n`);
      } finally {
        clearInterval(keepalive);
      }
      return;
    }
    send(res, 200, reply(await resultFor(method, params, context)));
  };
}
