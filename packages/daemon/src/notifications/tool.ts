/** The tool an agent uses to send the user a message of its own. */
import { AgentToolError, type AgentToolDefinition } from "../agent-tools/registry.js";
import type { NotificationCenter } from "./center.js";

const LIMITS = { title: 160, body: 500 } as const;

function text(args: Record<string, unknown>, name: keyof typeof LIMITS): string {
  const value = String(args[name]).trim();
  if (!value) throw new AgentToolError(`'${name}' must not be empty`);
  if (value.length > LIMITS[name]) {
    throw new AgentToolError(`'${name}' must be at most ${LIMITS[name]} characters`);
  }
  return value;
}

export function notifyUserTool(center: NotificationCenter): AgentToolDefinition {
  return {
    name: "notify_user",
    description:
      "Send the user a short notification, for something they should know now, such as a result they asked to be told about. The answer is `sent`, or `suppressed` when they are already looking at this chat, another agent started it, or they turned agent messages off. An error means it was not sent; a chat can send one a minute.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: `At most ${LIMITS.title} characters` },
        body: { type: "string", description: `At most ${LIMITS.body} characters` },
      },
      required: ["title", "body"],
    },
    // Changes nothing in the user's files, so it needs no approval in any access mode.
    access: "read",
    handler: async (args, context) => {
      const result = await center.notifyFromAgent(context.callerSessionId, {
        title: text(args, "title"),
        body: text(args, "body"),
      });
      if (result.status === "not_sent") throw new AgentToolError(`Not sent: ${result.reason}`);
      return result;
    },
  };
}
