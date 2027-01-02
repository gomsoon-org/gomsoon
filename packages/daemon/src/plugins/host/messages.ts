/**
 * What the daemon and a plugin's process say to each other, one JSON object per line over the
 * pipe on file descriptor 3. The daemon checks every message it receives against these shapes;
 * the plugin may send anything.
 */

import type { ProviderPrompt } from "../../providers/types.js";

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of an object, from the plugin's zod schema. */
  inputSchema: Record<string, unknown>;
  access: "read" | "write";
}

export interface CallingAgent {
  id: string;
  workspaceId: string;
  directory: string;
  provider: string;
  title: string;
}

export interface ProviderSpec {
  version: 1;
  id: string;
  capabilities: { stream: true; permission: true; cancel: true };
  models?: { id: string; label: string }[];
}

export type InterceptHookName =
  | "beforePromptSend"
  | "beforePermissionPrompt"
  | "beforeToolDisplay";

export type DaemonMessage =
  | { type: "turn"; id: number; provider: string; prompt: ProviderPrompt }
  | {
      type: "start";
      plugin: { id: string; directory: string };
      /** The compiled entry. */
      bundle: string;
    }
  | { type: "call"; id: number; tool: string; input: unknown; agent: CallingAgent }
  | { type: "request"; id: number; name: string; input: unknown }
  | { type: "hook"; id: number; name: InterceptHookName; context: unknown }
  | { type: "cancel"; id: number }
  | { type: "event"; name: string; payload: unknown }
  | { type: "reply"; id: number; ok: true; value: unknown }
  | { type: "reply"; id: number; ok: false; error: string }
  | { type: "ping" }
  | { type: "stop" };

export type HostMessage =
  | { type: "delta"; id: number; text: string }
  | { type: "permission"; id: number; turn: number; tool: string; input: Record<string, unknown> }
  | { type: "ready"; providers?: ProviderSpec[]; tools: ToolSpec[]; requests: string[]; hooks?: InterceptHookName[] }
  | { type: "failed"; error: string }
  | { type: "result"; id: number; ok: true; value: unknown }
  | { type: "result"; id: number; ok: false; error: string }
  | { type: "sdk"; id: number; method: string; args: unknown }
  | { type: "listen"; events: string[] }
  | { type: "hooks"; hooks: InterceptHookName[] }
  | { type: "publish"; name: string; payload: unknown }
  | { type: "pong" }
  | { type: "stopped" };
