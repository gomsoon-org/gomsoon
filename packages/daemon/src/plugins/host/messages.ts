/**
 * What the daemon and a plugin's process say to each other, one JSON object per line over the
 * pipe on file descriptor 3. The daemon checks every message it receives against these shapes;
 * the plugin may send anything.
 */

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

export type DaemonMessage =
  | {
      type: "start";
      plugin: { id: string; directory: string };
      /** The compiled entry. */
      bundle: string;
    }
  | { type: "call"; id: number; tool: string; input: unknown; agent: CallingAgent }
  | { type: "request"; id: number; name: string; input: unknown }
  | { type: "cancel"; id: number }
  | { type: "event"; name: string; payload: unknown }
  | { type: "reply"; id: number; ok: true; value: unknown }
  | { type: "reply"; id: number; ok: false; error: string }
  | { type: "ping" }
  | { type: "stop" };

export type HostMessage =
  | { type: "ready"; tools: ToolSpec[]; requests: string[] }
  | { type: "failed"; error: string }
  | { type: "result"; id: number; ok: true; value: unknown }
  | { type: "result"; id: number; ok: false; error: string }
  | { type: "sdk"; id: number; method: string; args: unknown }
  | { type: "listen"; events: string[] }
  | { type: "publish"; name: string; payload: unknown }
  | { type: "pong" }
  | { type: "stopped" };
