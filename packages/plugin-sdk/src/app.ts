/**
 * The contract between a plugin's app part (`app.tsx`) and the Gomsoon app. It runs inside the app,
 * on the Mac and on paired devices, with the app's own React. A plugin imports only types from here.
 */
import type { ComponentType, CSSProperties, ReactNode } from "react";

/** What `app.tsx` exports by default. The returned function runs when the plugin goes away. */
export type AppEntry = (app: App) => void | (() => void);

export interface App {
  readonly plugin: { readonly id: string; readonly name: string };
  /** Parts that look and behave like the rest of Gomsoon. */
  readonly ui: Ui;
  screens: {
    /** A screen in the main area. */
    add(screen: Screen): void;
  };
  settings: {
    /** The plugin's settings screen, opened from its row under Settings → Plugins. */
    add(component: ComponentType): void;
  };
  chat: {
    /** Shown at the end of every chat. Render nothing when there is nothing to show. */
    addCard(component: ComponentType<ChatProps>): void;
    /** Custom isolated card renderer for matching tool calls in the chat timeline. */
    addToolRenderer(renderer: ToolCardRenderer): void;
  };
  workbench: {
    /** Adds a tab to the right workbench dock (and phone view bar) inside an isolated frame. */
    addTab(tab: WorkbenchTab): void;
  };
  overlays: {
    /** Adds a collapsible floating overlay widget anchored at the bottom-right of the chat pane. */
    add(overlay: OverlayWidget): void;
  };
  sidebar: {
    /** Adds a compact status badge rendered on each workspace row in the sidebar. */
    addStatusBadge(badge: SidebarStatusBadge): void;
  };
  composer: {
    /** A small control in the message box, such as a choice. */
    addControl(component: ComponentType<ChatProps>): void;
    /** Something that can be picked from the attach button and sent with a message. */
    addAttachmentSource(source: AttachmentSource): void;
  };
  commands: {
    /** An entry in the command center, with an optional keyboard shortcut. */
    add(command: Command): void;
  };
  /**
   * Calls a handler that `daemon.ts` added with `requests.handle`. A call that fails may still have
   * run, such as when the connection was lost before the answer arrived.
   */
  request<Output = unknown>(name: string, input?: unknown): Promise<Output>;
  /** Hears what `daemon.ts` sends with `publish`. Returns a function that stops listening. */
  subscribe(name: string, listener: (payload: unknown) => void): () => void;
  /**
   * A React hook around `request`. It asks again when `daemon.ts` publishes one of `refreshOn`,
   * and after the app has been out of touch.
   */
  useRequest<Output = unknown>(name: string, input?: unknown, options?: { refreshOn?: string[] }): Result<Output>;
  openScreen(id: string): void;
  openChat(agentId: string): void;
  /** Opens an `http` or `https` address outside the app. */
  openUrl(url: string): void;
  /** A short message at the bottom of the window. */
  toast(message: string): void;
}

export interface Result<Output> {
  data: Output | undefined;
  error: string | null;
  loading: boolean;
  reload(): void;
}

export interface ChatProps {
  /** The chat this copy is shown in. */
  agentId: string;
}

export interface WorkbenchTabProps {
  agentId: string;
  workspaceId: string;
}

export interface WorkbenchTab {
  /** Letters, digits and hyphens, unique in the plugin. */
  id: string;
  title: string;
  component: ComponentType<WorkbenchTabProps>;
}

export interface OverlayProps {
  agentId: string;
  workspaceId: string;
}

export interface OverlayWidget {
  /** Letters, digits and hyphens, unique in the plugin. */
  id: string;
  title: string;
  component: ComponentType<OverlayProps>;
  /** Whether the widget starts collapsed as a compact pill. Defaults to true. */
  defaultCollapsed?: boolean;
}

export interface PluginToolCallView {
  id: string;
  name: string;
  kind?: string;
  status: string;
  summary: string;
  input?: string;
  output?: string;
  title?: string;
  badge?: string;
}

export interface ToolCardProps {
  agentId: string;
  toolCall: PluginToolCallView;
}

export interface ToolCardRenderer {
  /** Letters, digits and hyphens, unique in the plugin. */
  id: string;
  title: string;
  /** Tool names this renderer handles. Use `["*"]` to match all tools. */
  toolNames: string[];
  component: ComponentType<ToolCardProps>;
}

export interface SidebarBadgeProps {
  workspaceId: string;
  directory: string;
  name: string;
}

export interface SidebarStatusBadge {
  /** Letters, digits and hyphens, unique in the plugin. */
  id: string;
  title: string;
  component: ComponentType<SidebarBadgeProps>;
}

export interface Screen {
  /** Letters, digits and hyphens, unique in the plugin. */
  id: string;
  title: string;
  component: ComponentType;
  /** Also puts it in the sidebar. Defaults to true. */
  sidebar?: boolean;
}

export interface AttachmentSource {
  id: string;
  title: string;
  /** What there is to pick from, for what was typed. */
  search(query: string): Promise<AttachmentChoice[]>;
  /** The text that is attached, as a file of this name. It is read once, when picked. */
  read(id: string): Promise<{ name: string; text: string }>;
}

export interface AttachmentChoice {
  id: string;
  title: string;
  detail?: string;
}

export interface Command {
  id: string;
  title: string;
  /**
   * The suggested shortcut, such as `Mod+Shift+I`. `Mod` is ⌘ on a Mac and Ctrl elsewhere. Gomsoon's
   * own shortcuts come first, then the plugin installed earlier. The user can change it.
   */
  shortcut?: string;
  /** Offered only while this screen of the plugin is open. */
  screen?: string;
  run(): void | Promise<void>;
}

/** The parts the app gives a plugin. A failure in a handler is shown beside the part that raised it. */
export interface Ui {
  Stack: ComponentType<{ children?: ReactNode; row?: boolean; gap?: number; wrap?: boolean; grow?: boolean; scroll?: boolean; style?: CSSProperties }>;
  Heading: ComponentType<{ children?: ReactNode }>;
  Text: ComponentType<{ children?: ReactNode; muted?: boolean; small?: boolean }>;
  Card: ComponentType<{ children?: ReactNode; label?: string }>;
  Button: ComponentType<{
    children?: ReactNode;
    onPress(): void | Promise<void>;
    variant?: "primary" | "default" | "danger";
    disabled?: boolean;
  }>;
  TextField: ComponentType<{
    label: string;
    value: string;
    onChange(value: string): void;
    /** Enter in the field. */
    onSubmit?(value: string): void | Promise<void>;
    placeholder?: string;
    /** Keeps the label for screen readers only. */
    hideLabel?: boolean;
    /** Takes the keyboard when it appears. */
    autoFocus?: boolean;
  }>;
  Toggle: ComponentType<{ label: string; detail?: string; checked: boolean; onChange(checked: boolean): void }>;
  Select: ComponentType<{
    label: string;
    value: string;
    options: Array<{ value: string; label: string }>;
    onChange(value: string): void;
    hideLabel?: boolean;
  }>;
  /** A row of choices of which one is on, such as filters. */
  Chips: ComponentType<{
    label: string;
    value: string;
    options: Array<{ value: string; label: string }>;
    onChange(value: string): void;
  }>;
  List: ComponentType<{
    label: string;
    items: Array<{ id: string; title: string; detail?: string }>;
    selected?: string | null;
    onSelect(id: string): void;
  }>;
  /** A list beside what is selected in it. On a narrow screen one of them shows at a time. */
  ListDetail: ComponentType<{ list: ReactNode; detail: ReactNode | null; onBack(): void }>;
  Markdown: ComponentType<{ text: string }>;
  /** What to show when there is nothing to show, or something went wrong. */
  Notice: ComponentType<{ title: string; children?: ReactNode; error?: boolean }>;
}
