import type { ProviderId } from "@gomsoon/protocol";

export type SettingsSectionId =
  | "sidebar"
  | "messages"
  | "shortcuts"
  | "providers"
  | "profiles"
  | "tools"
  | "safety"
  | "plugins"
  | "daemon"
  | "notifications"
  | "remote"
  | "import";

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  group: "Workspace" | "Host & Agents";
  label: string;
  description: string;
  keywords: readonly string[];
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    id: "sidebar",
    group: "Workspace",
    label: "Sidebar preferences",
    description: "Visibility toggles and synced layout summary shared across desktop and mobile.",
    keywords: ["sidebar", "navigation", "rail", "layout", "order", "pins"],
  },
  {
    id: "messages",
    group: "Workspace",
    label: "Messages",
    description: "Choose how to send messages in all chats.",
    keywords: ["messages", "chat"],
  },
  {
    id: "shortcuts",
    group: "Workspace",
    label: "Keyboard shortcuts",
    description: "The keys for Gomsoon's actions and for plugin commands, on this device.",
    keywords: ["shortcuts", "keyboard", "keys", "keybindings", "hotkeys"],
  },
  {
    id: "providers",
    group: "Host & Agents",
    label: "Providers & Accounts",
    description: "Subscription accounts, priority order, quota fallback, and CLI settings per provider.",
    keywords: ["providers", "accounts", "claude", "codex", "gemini", "models", "cli", "env"],
  },
  {
    id: "profiles",
    group: "Host & Agents",
    label: "Agent profiles",
    description: "Reusable launch presets for provider, model, reasoning effort, and system prompts.",
    keywords: ["profiles", "agents", "presets", "templates"],
  },
  {
    id: "tools",
    group: "Host & Agents",
    label: "Instructions & tools",
    description: "What every agent on this daemon is told, and whether it can run other agents.",
    keywords: ["tools", "agent tools", "instructions", "system prompt", "mcp", "orchestration"],
  },
  {
    id: "safety",
    group: "Host & Agents",
    label: "Safety & Rules",
    description: "Host permission rules, opt-in auto-review, and runaway loop protection.",
    keywords: [
      "safety",
      "rules",
      "permission",
      "deny",
      "ask",
      "allow",
      "auto-review",
      "reviewer",
      "loop",
      "guard",
      "guardrails",
    ],
  },
  {
    id: "plugins",
    group: "Host & Agents",
    label: "Plugins",
    description: "Browse the marketplace or manage installed plugins.",
    keywords: ["plugins", "marketplace", "extensions", "add-ons", "tools"],
  },
  {
    id: "daemon",
    group: "Host & Agents",
    label: "Daemon config",
    description: "Local HTTP/WebSocket bind settings and discovery timeout.",
    keywords: ["daemon", "server", "host", "port", "config"],
  },
  {
    id: "notifications",
    group: "Host & Agents",
    label: "Notifications",
    description: "What this Mac tells you about while you are away from a chat.",
    keywords: ["notifications", "alerts", "banner", "notify"],
  },
  {
    id: "remote",
    group: "Host & Agents",
    label: "Remote access",
    description: "End-to-end encrypted WebSocket relay, QR code pairing, and paired devices.",
    keywords: ["remote", "relay", "mobile", "qr", "pairing", "wss", "e2ee"],
  },
  {
    id: "import",
    group: "Host & Agents",
    label: "Import CLI sessions",
    description:
      "Scan and bring active conversations from Claude Code, Codex, and Antigravity into Gomsoon.",
    keywords: [
      "import",
      "cli",
      "sessions",
      "claude",
      "codex",
      "antigravity",
      "scan",
      "sync",
      "native",
      "conversations",
    ],
  },
];

export interface SettingsCatalogEntry {
  id: string;
  section: SettingsSectionId;
  title: string;
  description: string;
  /** Unique DOM data-control-id for scroll-and-highlight jump. Null for a section page itself. */
  controlId: string | null;
  /** Provider tab to open before jumping to the control. */
  providerId?: ProviderId;
  /** English-only hidden keywords (synonyms, option values, CLI names). Never contains secret env values. */
  keywords: readonly string[];
}

export const SETTINGS_CATALOG: readonly SettingsCatalogEntry[] = [
  // Sidebar preferences
  {
    id: "sidebar.showArchived",
    section: "sidebar",
    title: "Show archived sessions",
    description: "Include archived sessions and workspaces in the synced sidebar.",
    controlId: "ctrl-sidebar-archived",
    keywords: ["archived", "hidden", "visibility", "sidebar", "sessions", "toggle"],
  },
  {
    id: "sidebar.showEmptyProjects",
    section: "sidebar",
    title: "Show empty projects",
    description: "Keep projects visible even when they have no active sessions.",
    controlId: "ctrl-sidebar-empty",
    keywords: ["empty", "projects", "visibility", "sidebar", "folders"],
  },
  {
    id: "messages.followUps",
    section: "messages",
    title: "Follow-ups and send key",
    description: "Steer the current reply or queue a message. Choose the shortcut for sending.",
    controlId: "ctrl-messages",
    keywords: ["steer", "queue", "send", "enter", "follow-ups"],
  },
  {
    id: "messages.webLinks",
    section: "messages",
    title: "Open web links in Gomsoon",
    description: "Show web pages beside the chat instead of in your default browser.",
    controlId: "ctrl-messages-web-links",
    keywords: ["browser", "url", "external", "link", "web"],
  },
  {
    id: "shortcuts.list",
    section: "shortcuts",
    title: "Keyboard shortcuts",
    description: "Change the keys of Gomsoon's actions and of plugin commands on this device.",
    controlId: "ctrl-shortcuts-list",
    keywords: ["shortcuts", "keyboard", "keys", "keybindings", "hotkeys", "rebind"],
  },
  {
    id: "sidebar.compactMode",
    section: "sidebar",
    title: "Compact sidebar mode",
    description: "Tighten vertical spacing so more workspaces and sessions fit on screen.",
    controlId: "ctrl-sidebar-compact",
    keywords: ["compact", "dense", "density", "sidebar", "spacing"],
  },
  {
    id: "sidebar.syncOrder",
    section: "sidebar",
    title: "Synced sidebar order",
    description: "Project order, workspace order, and pinned workspaces stored on the daemon.",
    controlId: "ctrl-sidebar-sync",
    keywords: ["sync", "order", "pins", "pinned", "version", "websocket"],
  },

  // Providers & Accounts
  {
    id: "providers.accounts.claude",
    section: "providers",
    title: "Claude Code accounts",
    description: "Add, rename, disable, re-authenticate, or remove Claude subscription accounts.",
    controlId: "ctrl-providers-tab-claude",
    providerId: "claude",
    keywords: ["claude", "anthropic", "login", "sign in", "oauth", "subscription", "cooldown"],
  },
  {
    id: "providers.accounts.codex",
    section: "providers",
    title: "Codex / GPT accounts",
    description: "Add, rename, disable, re-authenticate, or remove ChatGPT subscription accounts.",
    controlId: "ctrl-providers-tab-codex",
    providerId: "codex",
    keywords: ["codex", "openai", "chatgpt", "login", "sign in", "oauth", "device code", "cooldown"],
  },
  {
    id: "providers.accounts.antigravity",
    section: "providers",
    title: "Antigravity accounts",
    description: "Manage personal Google accounts and their priority in Antigravity.",
    controlId: "ctrl-providers-tab-antigravity",
    providerId: "antigravity",
    keywords: ["antigravity", "agy", "google", "login", "oauth", "subscription", "cooldown"],
  },
  {
    id: "providers.accounts.gemini",
    section: "providers",
    title: "Gemini CLI accounts",
    description: "Add, rename, disable, re-authenticate, or remove Google accounts for Gemini CLI.",
    controlId: "ctrl-providers-tab-gemini",
    providerId: "gemini",
    keywords: ["gemini", "google", "login", "sign in", "oauth", "subscription", "cooldown"],
  },
  {
    id: "providers.accounts.priority",
    section: "providers",
    title: "Account priority order",
    description:
      "Drag accounts to choose the default order and where fallback goes next. Per-workspace orders are opened from each workspace in the sidebar.",
    controlId: "ctrl-providers-account-priority",
    keywords: ["account", "priority", "reorder", "queue", "active", "order", "workspace"],
  },
  {
    id: "providers.accounts.autoFallback",
    section: "providers",
    title: "Auto-fallback on quota limit",
    description: "Switch mid-turn to the next ready account when quota runs out or sign-in expires.",
    controlId: "ctrl-providers-auto-fallback",
    keywords: ["quota", "rate limit", "failover", "switch", "exhausted"],
  },
  {
    id: "providers.accounts.waitResume",
    section: "providers",
    title: "Wait & auto-resume when all exhausted",
    description: "Pause the turn until the earliest quota reset, then continue instead of failing.",
    controlId: "ctrl-providers-wait-resume",
    keywords: ["wait-resume", "quota", "reset", "countdown", "retry"],
  },
  {
    id: "providers.accounts.earliestWeeklyReset",
    section: "providers",
    title: "Prioritize earliest weekly reset",
    description:
      "Start with the account whose weekly quota resets soonest. Manual order stays the tie-breaker.",
    controlId: "ctrl-providers-earliest-weekly-reset",
    keywords: ["weekly", "reset", "quota", "earliest", "priority", "order", "burn"],
  },
  {
    id: "providers.models",
    section: "providers",
    title: "CLI model discovery",
    description: "Refresh available models from the installed Claude Code, Codex, Gemini, and agy CLIs.",
    controlId: "ctrl-providers-refresh",
    keywords: ["models", "catalog", "discover", "refresh", "claude", "codex", "gemini", "antigravity", "cli"],
  },
  {
    id: "providers.claude.enabled",
    section: "providers",
    title: "Claude Code enabled",
    description: "Allow the daemon to discover models and run Claude Code sessions.",
    controlId: "ctrl-provider-claude-enabled",
    providerId: "claude",
    keywords: ["claude", "anthropic", "provider", "enable", "disable", "toggle"],
  },
  {
    id: "providers.claude.command",
    section: "providers",
    title: "Claude CLI command override",
    description: "Custom binary path or command arguments for launching Claude Code.",
    controlId: "ctrl-provider-claude-command",
    providerId: "claude",
    keywords: ["claude", "binary", "path", "executable", "command", "override"],
  },
  {
    id: "providers.claude.env",
    section: "providers",
    title: "Claude environment variables",
    description: "Extra env vars and unset variables for Claude Code (sensitive keys masked).",
    controlId: "ctrl-provider-claude-env",
    providerId: "claude",
    keywords: ["claude", "env", "environment", "api key", "token", "secret", "unsetEnv", "proxy"],
  },
  {
    id: "providers.codex.enabled",
    section: "providers",
    title: "Codex enabled",
    description: "Allow the daemon to discover models and run OpenAI Codex sessions.",
    controlId: "ctrl-provider-codex-enabled",
    providerId: "codex",
    keywords: ["codex", "openai", "gpt", "provider", "enable", "disable", "toggle"],
  },
  {
    id: "providers.codex.command",
    section: "providers",
    title: "Codex CLI command override",
    description: "Custom binary path or prefix flags for launching Codex.",
    controlId: "ctrl-provider-codex-command",
    providerId: "codex",
    keywords: ["codex", "binary", "path", "executable", "command", "override"],
  },
  {
    id: "providers.codex.env",
    section: "providers",
    title: "Codex environment variables",
    description: "Extra env vars and unset variables for Codex (sensitive keys masked).",
    controlId: "ctrl-provider-codex-env",
    providerId: "codex",
    keywords: ["codex", "env", "environment", "api key", "token", "secret", "unsetEnv"],
  },
  {
    id: "providers.gemini.enabled",
    section: "providers",
    title: "Gemini CLI enabled",
    description: "Allow the daemon to discover models and run Gemini CLI sessions.",
    controlId: "ctrl-provider-gemini-enabled",
    providerId: "gemini",
    keywords: ["gemini", "google", "provider", "enable", "disable", "toggle"],
  },
  {
    id: "providers.gemini.command",
    section: "providers",
    title: "Gemini CLI command override",
    description: "Custom binary path or flags for launching Gemini CLI over ACP.",
    controlId: "ctrl-provider-gemini-command",
    providerId: "gemini",
    keywords: ["gemini", "acp", "binary", "path", "executable", "command", "override"],
  },
  {
    id: "providers.gemini.env",
    section: "providers",
    title: "Gemini environment variables",
    description: "Extra env vars and unset variables for Gemini CLI (sensitive keys masked).",
    controlId: "ctrl-provider-gemini-env",
    providerId: "gemini",
    keywords: ["gemini", "env", "environment", "api key", "token", "secret", "unsetEnv"],
  },

  {
    id: "providers.antigravity.enabled",
    section: "providers",
    title: "Antigravity enabled",
    description: "Allow the daemon to discover models and run Antigravity sessions.",
    controlId: "ctrl-provider-antigravity-enabled",
    providerId: "antigravity",
    keywords: ["antigravity", "agy", "provider", "enable", "disable", "toggle"],
  },
  {
    id: "providers.antigravity.command",
    section: "providers",
    title: "Antigravity CLI command override",
    description: "Custom binary path or flags for launching agy.",
    controlId: "ctrl-provider-antigravity-command",
    providerId: "antigravity",
    keywords: ["antigravity", "agy", "binary", "path", "executable", "command", "override"],
  },
  {
    id: "providers.antigravity.env",
    section: "providers",
    title: "Antigravity environment variables",
    description: "Extra env vars and unset variables for Antigravity (sensitive keys masked).",
    controlId: "ctrl-provider-antigravity-env",
    providerId: "antigravity",
    keywords: ["antigravity", "agy", "env", "environment", "api key", "token", "secret", "unsetEnv"],
  },

  // Agent profiles
  {
    id: "profiles.list",
    section: "profiles",
    title: "Saved agent profiles",
    description: "Create, edit, or delete reusable agent profiles persisted in daemon config.",
    controlId: "ctrl-profiles-list",
    keywords: ["agent", "profile", "preset", "create", "delete", "model", "reasoning", "effort", "mode"],
  },
  {
    id: "profiles.appendSystemPrompt",
    section: "profiles",
    title: "Profile appendSystemPrompt",
    description: "Per-profile instructions appended to the agent system prompt.",
    controlId: "ctrl-profiles-prompt",
    keywords: ["system prompt", "appendSystemPrompt", "instructions", "profile", "notes"],
  },

  // Instructions & tools
  {
    id: "tools.appendSystemPrompt",
    section: "tools",
    title: "Global appendSystemPrompt",
    description: "Instructions appended to every agent launched by this daemon.",
    controlId: "ctrl-tools-prompt",
    keywords: ["system prompt", "appendSystemPrompt", "global", "instructions", "rules"],
  },
  {
    id: "tools.agentTools",
    section: "tools",
    title: "Agent tools",
    description: "Let agents start other agents, answer their requests, and use terminals.",
    controlId: "ctrl-tools-agent",
    keywords: ["agent tools", "mcp", "subagent", "orchestration", "terminal", "enable", "disable"],
  },

  // Safety & Rules
  {
    id: "safety.permissionRules",
    section: "safety",
    title: "Host permission rules",
    description: "Declarative deny, ask, and allow rules evaluated on every host permission request.",
    controlId: "ctrl-safety-rules",
    keywords: ["safety", "permission", "rules", "deny", "ask", "allow", "command", "path", "scope"],
  },
  {
    id: "safety.autoReview",
    section: "safety",
    title: "Permission auto-review",
    description: "Opt-in AI reviewer provider, model override, and enabled workspaces.",
    controlId: "ctrl-safety-auto-review",
    keywords: ["auto-review", "reviewer", "permission", "workspace", "opt-in", "safety"],
  },
  {
    id: "safety.loopGuard",
    section: "safety",
    title: "Runaway loop guard",
    description: "Pause turns automatically after repeated identical tool failures.",
    controlId: "ctrl-safety-loop-guard",
    keywords: ["loop", "guard", "breaker", "pause", "failures", "threshold", "resume"],
  },

  // Daemon config
  {
    id: "daemon.host",
    section: "daemon",
    title: "Daemon bind host",
    description: "Network interface the local daemon binds to (default 127.0.0.1).",
    controlId: "ctrl-daemon-host",
    keywords: ["host", "bind", "loopback", "127.0.0.1", "lan", "network", "listen"],
  },
  {
    id: "daemon.port",
    section: "daemon",
    title: "Daemon port",
    description: "TCP port for the daemon HTTP and WebSocket API (default 7420).",
    controlId: "ctrl-daemon-port",
    keywords: ["port", "7420", "http", "websocket", "server", "tcp"],
  },
  {
    id: "daemon.catalogRefreshTimeoutMs",
    section: "daemon",
    title: "Catalog refresh timeout",
    description: "Maximum wait time in milliseconds when probing each provider CLI.",
    controlId: "ctrl-daemon-timeout",
    keywords: ["timeout", "ms", "15000", "refresh", "probe", "catalog", "milliseconds"],
  },

  {
    id: "daemon.openAtLogin",
    section: "daemon",
    title: "Open Gomsoon at login",
    description: "Start the Mac app at login so that schedules run without opening it.",
    controlId: "ctrl-daemon-login",
    keywords: ["login", "startup", "autostart", "boot", "schedule", "background"],
  },

  {
    id: "daemon.keepRunningAfterQuit",
    section: "daemon",
    title: "Keep daemon running after quit",
    description: "Leave the local daemon running in the background after quitting the Mac app.",
    controlId: "ctrl-daemon-keep-running",
    keywords: ["quit", "background", "daemon", "keep", "running", "close", "exit"],
  },

  {
    id: "daemon.resumeOnStartup",
    section: "daemon",
    title: "Resume chats on restart",
    description: "Continue interrupted chats automatically when Gomsoon starts.",
    controlId: "ctrl-daemon-resume",
    keywords: ["startup", "recovery", "automatic", "restart"],
  },

  // Notifications
  {
    id: "notifications.enabled",
    section: "notifications",
    title: "Notifications on this Mac",
    description: "Turning this off silences every notification.",
    controlId: "ctrl-notifications-all",
    keywords: ["notifications", "mute", "silence", "do not disturb", "off"],
  },
  {
    id: "notifications.sound",
    section: "notifications",
    title: "Notification sound",
    description: "Play the system sound with each notification.",
    controlId: "notification-sound",
    keywords: ["sound", "audio", "beep", "silent", "mute", "notification"],
  },
  {
    id: "notifications.finished",
    section: "notifications",
    title: "Finished",
    description: "Notify when an agent you started completes its work.",
    controlId: "ctrl-notifications-finished",
    keywords: ["finished", "done", "complete", "notification"],
  },
  {
    id: "notifications.failed",
    section: "notifications",
    title: "Failed",
    description: "Notify when an agent or a scheduled run stops with an error.",
    controlId: "ctrl-notifications-failed",
    keywords: ["failed", "error", "notification"],
  },
  {
    id: "notifications.permission",
    section: "notifications",
    title: "Waiting for permission",
    description: "Notify when an agent cannot go on until you allow something.",
    controlId: "ctrl-notifications-permission",
    keywords: ["permission", "approval", "allow", "notification"],
  },
  {
    id: "notifications.agentMessages",
    section: "notifications",
    title: "Agent messages",
    description: "Titles and text that an agent sends itself.",
    controlId: "ctrl-notifications-agent",
    keywords: ["notify_user", "agent", "message", "notification"],
  },
  {
    id: "notifications.pluginMessages",
    section: "notifications",
    title: "Plugin messages",
    description: "Titles and text that a plugin sends.",
    controlId: "ctrl-notifications-plugin",
    keywords: ["plugin", "message", "notification"],
  },
  {
    id: "plugins.enabled",
    section: "plugins",
    title: "Run plugins",
    description: "Turn every plugin on or off.",
    controlId: "ctrl-plugins-enabled",
    keywords: ["plugin", "disable", "enable"],
  },
  {
    id: "plugins.add",
    section: "plugins",
    title: "Add a plugin",
    description: "Install from GitHub or from a folder.",
    controlId: "ctrl-plugins-add",
    keywords: ["plugin", "install", "github", "folder"],
  },
  {
    id: "notifications.phones",
    section: "notifications",
    title: "Paired phones",
    description: "Skip alerts on paired phones while you are at your desk.",
    controlId: "ctrl-notifications-phones",
    keywords: ["phone", "mobile", "away", "skip", "silence", "mac", "only when away", "notification"],
  },
  {
    id: "notifications.test",
    section: "notifications",
    title: "Test notification",
    description: "Show one notification now.",
    controlId: "ctrl-notifications-test",
    keywords: ["test", "try", "check", "notification"],
  },

  // Remote access
  {
    id: "remote.relayUrl",
    section: "remote",
    title: "Relay server URL",
    description: "Relay for encrypted remote access. Empty uses the Gomsoon relay.",
    controlId: "ctrl-remote-relay",
    keywords: ["relay", "wss", "https", "remote", "url", "tunnel"],
  },
  {
    id: "remote.qrPairing",
    section: "remote",
    title: "QR code device pairing",
    description: "End-to-end encrypted X25519 + ChaCha20-Poly1305 phone pairing.",
    controlId: "ctrl-remote-qr",
    keywords: ["qr", "pair", "pairing", "mobile", "phone", "android", "e2e", "x25519", "chacha20"],
  },
  {
    id: "remote.pairedDevices",
    section: "remote",
    title: "Paired devices",
    description: "View and revoke remote mobile or browser devices paired with this Mac.",
    controlId: "ctrl-remote-devices",
    keywords: ["devices", "paired", "revoke", "mobile", "phone", "android", "access"],
  },

  // Import CLI sessions
  {
    id: "import.cliSessions",
    section: "import",
    title: "Import active CLI sessions",
    description:
      "Scan local Claude Code, Codex, and Antigravity folders and bring active conversations into Gomsoon.",
    controlId: "ctrl-import-cli-sessions",
    keywords: [
      "import",
      "cli",
      "sessions",
      "claude",
      "codex",
      "antigravity",
      "scan",
      "sync",
      "native",
      "conversations",
    ],
  },
];
