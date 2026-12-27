import type { ChatSessionProvider } from "@gomsoon/protocol";
import {
  buildSettingsSearchItems,
  compareSearchScores,
  scoreSearchFields,
  searchSettings,
  type SearchScore,
  type SettingsSearchItem,
} from "../settings/search";

export interface CommandCenterSessionSummary {
  id: string;
  title: string;
  workspaceName: string;
  provider: ChatSessionProvider;
  updatedAt: string;
  status?: string; archived?: boolean;
}

export interface CommandCenterActionItem {
  kind: "action";
  id: string;
  title: string;
  subtitle: string;
  actionId: "open-settings" | "import-sessions" | "refresh-providers";
  keywords: readonly string[];
}

export interface CommandCenterSessionItem {
  kind: "session";
  id: string;
  session: CommandCenterSessionSummary;
}

export interface CommandCenterSettingItem {
  kind: "setting";
  id: string;
  item: SettingsSearchItem;
}

/** A command a plugin added. */
export interface CommandCenterCommandItem {
  kind: "command";
  id: string;
  title: string;
  subtitle: string;
  /** Its shortcut as shown, when it has one that works. */
  shortcut: string | null;
  run: () => void;
}

export type CommandCenterItem =
  | CommandCenterCommandItem
  | CommandCenterActionItem
  | CommandCenterSessionItem
  | CommandCenterSettingItem;

export interface CommandCenterSection {
  id: "actions" | "sessions" | "settings";
  title: string;
  totalCount: number;
  items: readonly CommandCenterItem[];
}

const BUILTIN_ACTIONS: readonly CommandCenterActionItem[] = [
  {
    kind: "action",
    id: "action:open-settings",
    title: "Open Settings",
    subtitle: "Configure providers, agent profiles, sidebar, daemon, and remote access",
    actionId: "open-settings",
    keywords: ["preferences", "configuration", "options"],
  },
  {
    kind: "action",
    id: "action:import-sessions",
    title: "Import active CLI sessions",
    subtitle: "Scan Claude Code, Codex, and Antigravity for non-archived sessions",
    actionId: "import-sessions",
    keywords: ["sync", "import", "scan", "claude", "codex", "antigravity"],
  },
  {
    kind: "action",
    id: "action:refresh-providers",
    title: "Refresh provider model catalogs",
    subtitle: "Re-probe installed CLI binaries for available models",
    actionId: "refresh-providers",
    keywords: ["models", "providers", "discover", "reload"],
  },
];

export interface BuildCommandCenterSectionsInput {
  query: string;
  sessions: readonly CommandCenterSessionSummary[];
  settingsItems?: readonly SettingsSearchItem[];
  maxSessions?: number;
  maxSettings?: number;
  commands?: readonly CommandCenterCommandItem[];
}

export function buildCommandCenterSections(
  input: BuildCommandCenterSectionsInput,
): CommandCenterSection[] {
  const trimmed = input.query.trim();
  const maxSessions = input.maxSessions ?? 8;
  const maxSettings = input.maxSettings ?? 25;
  const settingsItems = input.settingsItems ?? buildSettingsSearchItems();

  const sections: CommandCenterSection[] = [];
  const commands = input.commands ?? [];

  if (!trimmed) {
    sections.push({
      id: "actions",
      title: "Actions",
      totalCount: BUILTIN_ACTIONS.length + commands.length,
      items: [...BUILTIN_ACTIONS, ...commands],
    });
    if (input.sessions.length > 0) {
      sections.push({
        id: "sessions",
        title: "Recent sessions",
        totalCount: input.sessions.length,
        items: input.sessions.slice(0, maxSessions).map((session) => ({
          kind: "session" as const,
          id: `session:${session.id}`,
          session,
        })),
      });
    }
    return sections;
  }

  // Filter actions
  const matchedActions: Array<{
    item: CommandCenterActionItem | CommandCenterCommandItem;
    score: SearchScore;
    idx: number;
  }> = [];
  [...BUILTIN_ACTIONS, ...commands].forEach((action, idx) => {
    const score = scoreSearchFields(trimmed, {
      visible: [action.title, action.subtitle],
      hidden: action.kind === "action" ? action.keywords : [],
    });
    if (score) matchedActions.push({ item: action, score, idx });
  });
  matchedActions.sort((a, b) => compareSearchScores(a.score, b.score) || a.idx - b.idx);
  if (matchedActions.length > 0) {
    sections.push({
      id: "actions",
      title: "Actions",
      totalCount: matchedActions.length,
      items: matchedActions.map((e) => e.item),
    });
  }

  // Filter sessions
  const matchedSessions: Array<{
    item: CommandCenterSessionItem;
    score: SearchScore;
    idx: number;
  }> = [];
  input.sessions.forEach((session, idx) => {
    const score = scoreSearchFields(trimmed, {
      visible: [session.title, session.workspaceName],
      hidden: [session.provider],
    });
    if (score) {
      matchedSessions.push({
        item: { kind: "session", id: `session:${session.id}`, session },
        score,
        idx,
      });
    }
  });
  matchedSessions.sort((a, b) => compareSearchScores(a.score, b.score) || a.idx - b.idx);
  if (matchedSessions.length > 0) {
    sections.push({
      id: "sessions",
      title: "Sessions",
      totalCount: matchedSessions.length,
      items: matchedSessions.slice(0, maxSessions).map((e) => e.item),
    });
  }

  // Separate Settings section (query-only, ranked with settings search engine)
  const allMatchedSettings = searchSettings(settingsItems, trimmed);
  if (allMatchedSettings.length > 0) {
    sections.push({
      id: "settings",
      title: "Settings",
      totalCount: allMatchedSettings.length,
      items: allMatchedSettings.slice(0, maxSettings).map((item) => ({
        kind: "setting" as const,
        id: `setting:${item.id}`,
        item,
      })),
    });
  }

  return sections;
}
