import { ACCESS_RANK, type ChatSessionProvider, type PermissionMode } from "@gomsoon/protocol";

/** The subset of JSON Schema that tool inputs use. MCP clients receive it unchanged. */
export interface JsonSchema {
  type?: "object" | "string" | "integer" | "number" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: string[];
  additionalProperties?: boolean;
}

/** `read` tools only report. `write` tools change something and follow the caller's access mode. */
export type ToolAccess = "read" | "write";

export interface ToolCaller {
  /** The chat whose agent is calling. */
  callerSessionId: string;
  /** Bound to the calling turn, never to a later turn of the same chat. */
  requestSelfArchive?: () => void;
  provider: ChatSessionProvider;
  /** Access mode of the turn that is calling. */
  mode: PermissionMode;
}

export interface ToolContext extends ToolCaller {
  /** The `seen` of the card the user allowed, for a tool to hold the call to. */
  seen?: string;
}

/** Shown on the permission card, so that the user sees what they allow. */
export interface ApprovalPreview {
  /** Stands for the state the card describes, when a later change must not be allowed by it. */
  seen?: string;
  summary?: string;
  /** The text that will be run, typed or sent. */
  command?: string;
  cwd?: string;
  /** Shown instead of the raw arguments. */
  details?: Record<string, unknown>;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Defaults to `write`, so that a new tool is never open in plan mode by accident. */
  access?: ToolAccess;
  /** Refuses a call that can never succeed, by throwing, before the user is asked about it. */
  check?: (args: Record<string, unknown>, context: ToolContext) => void;
  /** What the user is shown when asked to allow a call. */
  preview?: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => ApprovalPreview | Promise<ApprovalPreview>;
  handler: (args: Record<string, unknown>, context: ToolContext) => unknown;
}

export interface AgentToolRegistryOptions {
  /** Asks the user before a change in ask mode or Codex auto mode. */
  approve: (
    context: ToolContext,
    tool: AgentToolDefinition,
    args: Record<string, unknown>,
    preview: ApprovalPreview,
  ) => Promise<boolean | { allowed: boolean; reason?: string }>;
}

/** A message for the calling agent, as opposed to a fault in the daemon. */

/** Whether `mode` may do more than `callerMode` may. */
export function exceedsMode(mode: PermissionMode, callerMode: PermissionMode): boolean {
  return ACCESS_RANK[mode] > ACCESS_RANK[callerMode];
}

export class AgentToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentToolError";
  }
}

function checkValue(value: unknown, schema: JsonSchema, path: string): string | null {
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return `'${path}' must be a string`;
      if (schema.enum && !schema.enum.includes(value)) {
        return `'${path}' must be one of: ${schema.enum.join(", ")}`;
      }
      return null;
    case "integer":
      return Number.isInteger(value) ? null : `'${path}' must be an integer`;
    case "number":
      return Number.isFinite(value) ? null : `'${path}' must be a number`;
    case "boolean":
      return typeof value === "boolean" ? null : `'${path}' must be true or false`;
    case "array": {
      if (!Array.isArray(value)) return `'${path}' must be a list`;
      for (const [index, item] of value.entries()) {
        const problem = schema.items ? checkValue(item, schema.items, `${path}[${index}]`) : null;
        if (problem) return problem;
      }
      return null;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return `'${path}' must be an object`;
      }
      const record = value as Record<string, unknown>;
      for (const key of schema.required ?? []) {
        if (record[key] === undefined) return `'${key}' is required`;
      }
      for (const [key, entry] of Object.entries(record)) {
        const child = schema.properties?.[key];
        if (!child) {
          if (schema.properties && schema.additionalProperties !== true) {
            return `'${key}' is not a parameter of this tool`;
          }
          continue;
        }
        const problem = checkValue(entry, child, key);
        if (problem) return problem;
      }
      return null;
    }
    default:
      return null;
  }
}

export class AgentToolRegistry {
  private readonly tools = new Map<string, AgentToolDefinition>();

  constructor(private readonly options: AgentToolRegistryOptions) {}

  /** Returns a function that removes this tool again, for code that can be unloaded. */
  register(tool: AgentToolDefinition): () => void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool '${tool.name}' is already registered`);
    }
    this.tools.set(tool.name, tool);
    return () => {
      if (this.tools.get(tool.name) === tool) this.tools.delete(tool.name);
    };
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  readTools(): string[] {
    return [...this.tools.values()].filter((tool) => tool.access === "read").map((tool) => tool.name);
  }

  list(): Array<Pick<AgentToolDefinition, "name" | "description" | "inputSchema">> {
    return [...this.tools.values()].map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
  }

  async call(name: string, args: unknown, context: ToolContext): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new AgentToolError(`Unknown tool: ${name}`);

    const input = args ?? {};
    const problem = checkValue(input, { ...tool.inputSchema, type: "object" }, "arguments");
    if (problem) throw new AgentToolError(problem);
    const record = input as Record<string, unknown>;

    const changes = tool.access !== "read";
    if (changes && context.mode === "plan") {
      throw new AgentToolError(`${name} changes things, which plan mode does not allow`);
    }
    tool.check?.(record, context);
    // Only Claude Code's reviewer is known to check these calls itself.
    const needsApproval =
      changes &&
      (context.mode === "ask" ||
        context.mode === "edits" ||
        (context.mode === "review" && context.provider !== "claude") ||
        (context.provider === "codex" && context.mode !== "full"));
    if (needsApproval) {
      const preview = (await tool.preview?.(record, context)) ?? {};
      const verdict = await this.options.approve(context, tool, record, preview);
      const allowed = typeof verdict === "boolean" ? verdict : verdict.allowed;
      if (!allowed) {
        const reason = typeof verdict === "object" && verdict.reason ? verdict.reason : `The user denied ${name}`;
        throw new AgentToolError(reason);
      }
      // The answer can take a while, and what was true before it may not be any more.
      if (this.tools.get(name) !== tool) throw new AgentToolError(`Unknown tool: ${name}`);
      tool.check?.(record, context);
      return tool.handler(record, { ...context, seen: preview.seen });
    }
    return tool.handler(record, context);
  }
}
