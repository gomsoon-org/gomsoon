import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "./launch-config.js";


const MANIFEST = JSON.stringify({
  name: "gomsoon-opencode-policy",
  version: "1.0.0",
  type: "module",
  main: "./index.js",
  exports: { ".": "./index.js", "./server": "./index.js" },
});

/**
 * OpenCode runs commands and edits without asking unless its configuration says otherwise, and ACP has no
 * setting for that. This plugin makes each launch follow the chat's access mode. OpenCode 2 calls `setup`,
 * OpenCode 1 calls `server`. A denial in the user's configuration always stays.
 */
const PLUGIN = `// Written by Gomsoon. Changes are overwritten.
const FREE = new Set(["read", "grep", "glob", "list", "lsp", "todowrite", "skill", "question", "external_directory"]);

const decide = (mode, action, effect) => {
  if (effect === "deny") return "deny";
  if (mode === "auto") return "allow";
  if (mode === "plan" && action === "edit") return "deny";
  return effect === "allow" && !FREE.has(action) ? "ask" : effect;
};

// OpenCode 2 has tools of its own that change things without a permission check, such as an automation that
// runs a prompt later, outside this chat. Only the ones that read, or that do check, run in Ask and Plan.
const OWN = /^(automation|opencode)(\\.|$)/;
const OWN_CHECKED = new Set(["list", "search", "read", "models", "worktree_list", "worktree_remove"]);

// OpenCode 1 has no evaluation hook, so its rules are rewritten. The last matching rule wins there.
const last = (rules, key, effect) => {
  delete rules[key];
  rules[key] = effect;
};
const rewrite = (mode, rules) => {
  const out = {};
  for (const [key, value] of Object.entries(typeof rules === "string" ? { "*": rules } : rules ?? {})) {
    // The base rules below already cover it, without asking for plain reads.
    if (/^\\*+$/.test(key) && value === "allow" && mode !== "auto") continue;
    out[key] = typeof value === "string"
      ? decide(mode, key, value)
      : Object.fromEntries(Object.entries(value).map(([target, effect]) => [target, decide(mode, key, effect)]));
  }
  return out;
};
// Spelled as patterns so that they rarely share a key with the user's rules, which must come after them.
const BASE = {
  auto: { "**": "allow" },
  ask: {
    "**": "ask",
    "rea?": { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" },
    "gre?": "allow", "glo?": "allow", "lis?": "allow", "ls?": "allow", "todowrit?": "allow", "skil?": "allow",
  },
};
const withBase = (mode, rules) => {
  const out = {};
  for (const [key, value] of Object.entries(BASE[mode] ?? BASE.ask)) {
    if (!(key in rules)) out[key] = value;
    // The rule for everything has to stay. More stars mean the same.
    else if (key === "**") {
      let all = "***";
      while (all in rules) all += "*";
      out[all] = value;
    }
  }
  return { ...out, ...rules };
};

export default {
  id: "gomsoon-policy",
  async setup(context) {
    const { mode, marker } = context.options;
    // Subagents run in the background there. The turn, and with it the process, ends before they do.
    await context.permission.hook("evaluate", (request) => {
      request.effect = request.action === "subagent" ? "deny" : decide(mode, request.action, request.effect);
    });
    if (mode !== "auto") await context.tool.hook("execute.before", ({ info }) => {
      if (OWN.test(info?.options?.namespace ?? "") && !OWN_CHECKED.has(info.name))
        throw new Error("Gomsoon allows this tool only in Allow all, because OpenCode does not ask before running it.");
    });
    await context.agent.transform((agents) => {
      for (const agent of agents.list()) agent.permissions.push({ action: "subagent", resource: "*", effect: "deny" });
      agents.update(marker, (agent) => {
        agent.mode = "primary";
        agent.description = "Marks that Gomsoon's access mode is in force.";
      });
    });
  },
  async server(_input, { mode, marker }) {
    return {
      async config(config) {
        config.agent ??= {};
        const permission = withBase(mode, rewrite(mode, config.permission));
        const limited = [permission];
        for (const agent of Object.values(config.agent)) {
          if (!agent?.permission) continue;
          agent.permission = rewrite(mode, agent.permission);
          limited.push(agent.permission);
        }
        // A question from a subagent never reaches ACP clients and would hang the turn.
        if (mode !== "auto") for (const rules of limited) last(rules, "task", "deny");
        if (mode === "plan") for (const rules of limited) last(rules, "edit", "deny");
        config.permission = permission;
        config.agent[marker] = { mode: "primary", description: "Marks that Gomsoon's access mode is in force." };
      },
    };
  },
};
`;

/** Writes only when needed: OpenCode reloads a plugin whose files change under a running session. */
function publish(directory: string, name: string, text: string): void {
  const file = join(directory, name);
  try {
    if (readFileSync(file, "utf8") === text) return;
  } catch {
    // Not written yet.
  }
  const temp = `${file}.${randomUUID()}`;
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** The user's inline OpenCode configuration with the policy for this access mode added to it. */
export function policyConfigContent(directory: string, mode: string, inherited: string | undefined): string {
  let content: unknown = {};
  if (inherited?.trim()) {
    try {
      content = JSON.parse(inherited);
    } catch {
      content = undefined;
    }
  }
  if (!isRecord(content) || ["plugin", "plugins"].some((key) => key in content && !Array.isArray(content[key]))) {
    throw new Error("OPENCODE_CONFIG_CONTENT on the host is not plain JSON configuration, so OpenCode cannot start with this chat's permission.");
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  publish(directory, "package.json", MANIFEST);
  publish(directory, "index.js", PLUGIN);
  const url = pathToFileURL(directory).href;
  // A new name for each launch, so that no agent in a configuration file can pass for it.
  const options = { mode, marker: `gomsoon-${mode}-${randomUUID()}` };
  // The policy goes last. OpenCode 2 loads its own `plugins` list after the older `plugin` one.
  const [key, entry] = "plugins" in content ? ["plugins", { package: url, options }] : ["plugin", [url, options]];
  return JSON.stringify({ ...content, [key as string]: [...((content[key as string] as unknown[]) ?? []), entry] });
}

/** The agent the policy of this launch adds. OpenCode lists it only when the policy is really in force. */
export function policyMarker(configContent: string | undefined): string | undefined {
  const content: unknown = JSON.parse(configContent || "{}");
  if (!isRecord(content)) return undefined;
  const entry: unknown = ((content["plugins"] ?? content["plugin"]) as unknown[] | undefined)?.at(-1);
  const options: unknown = Array.isArray(entry) ? entry[1] : isRecord(entry) ? entry["options"] : undefined;
  return isRecord(options) && typeof options["marker"] === "string" ? options["marker"] : undefined;
}
