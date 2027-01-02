/**
 * Typed, allowlisted postMessage RPC protocol between the Gomsoon host and isolated plugin UI
 * iframes. Every guest-to-host message must carry the session token, matching channel, and an
 * allowlisted message type with validated fields.
 */

import type { PluginToolCallView } from "@gomsoon/plugin-sdk/app";

export const PLUGIN_SANDBOX_CHANNEL = "gomsoon.plugin.sandbox.v1";

export type ThemeScheme = "dark" | "light";

export interface PluginThemeSnapshot {
  scheme: ThemeScheme;
  narrow: boolean;
  tokens: Record<string, string>;
}

export type PluginSurfaceTarget =
  | { kind: "controller" }
  | { kind: "screen"; id: string }
  | { kind: "settings"; index: number }
  | { kind: "card"; index: number; agentId: string }
  | { kind: "control"; index: number; agentId: string }
  | { kind: "workbenchTab"; id: string; agentId: string; workspaceId: string }
  | { kind: "overlay"; id: string; agentId: string; workspaceId: string }
  | { kind: "toolCard"; id: string; agentId: string; toolCall: PluginToolCallView }
  | { kind: "sidebarBadge"; id: string; workspaceId: string; directory: string; name: string };

export interface RegisteredScreenMeta {
  id: string;
  title: string;
  sidebar?: boolean;
}

export interface RegisteredSourceMeta {
  id: string;
  title: string;
}

export interface RegisteredCommandMeta {
  id: string;
  title: string;
  shortcut?: string;
  screen?: string;
}

export interface RegisteredWorkbenchTabMeta {
  id: string;
  title: string;
}

export interface RegisteredOverlayMeta {
  id: string;
  title: string;
  defaultCollapsed?: boolean;
}

export interface RegisteredToolRendererMeta {
  id: string;
  title: string;
  toolNames: string[];
}

export interface RegisteredSidebarBadgeMeta {
  id: string;
  title: string;
}

export interface PluginManifestSnapshot {
  screens: RegisteredScreenMeta[];
  settingsCount: number;
  cardsCount: number;
  controlsCount: number;
  sources: RegisteredSourceMeta[];
  commands: RegisteredCommandMeta[];
  workbenchTabs?: RegisteredWorkbenchTabMeta[];
  overlays?: RegisteredOverlayMeta[];
  toolRenderers?: RegisteredToolRendererMeta[];
  sidebarBadges?: RegisteredSidebarBadgeMeta[];
}

export type GuestAction =
  | { action: "openScreen"; screenId: string }
  | { action: "openChat"; agentId: string }
  | { action: "openUrl"; url: string }
  | { action: "toast"; text: string };

export type GuestErrorSource = "init" | "render" | "runtime" | "handler";

export interface ForwardedKeyEvent {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat: boolean;
}

export type GuestToHostMessage =
  | { channel: typeof PLUGIN_SANDBOX_CHANNEL; token: string; type: "guest:boot" }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:ready";
      manifest: PluginManifestSnapshot;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:rpc-request";
      callId: string;
      name: string;
      input?: unknown;
    }
  | ({
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:action";
    } & GuestAction)
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:resize";
      height: number;
      width?: number;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:error";
      message: string;
      fatal: boolean;
      source: GuestErrorSource;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:invoke-response";
      callId: string;
      ok: true;
      result: unknown;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:invoke-response";
      callId: string;
      ok: false;
      error: string;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:pong";
      pingId: number;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:key";
      key: ForwardedKeyEvent;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      token: string;
      type: "guest:disposed";
    };

export type HostToGuestMessage =
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:init";
      pluginId: string;
      pluginName: string;
      code: string;
      surface: PluginSurfaceTarget;
      theme: PluginThemeSnapshot;
      epoch: number;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:theme";
      theme: PluginThemeSnapshot;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:rpc-response";
      callId: string;
      ok: true;
      result: unknown;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:rpc-response";
      callId: string;
      ok: false;
      error: string;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:event";
      name: string;
      payload: unknown;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:epoch";
      epoch: number;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:surface";
      surface: PluginSurfaceTarget;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:invoke-command";
      callId: string;
      commandId: string;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:invoke-source";
      callId: string;
      sourceId: string;
      action: "search" | "read";
      arg: string;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:ping";
      pingId: number;
    }
  | {
      channel: typeof PLUGIN_SANDBOX_CHANNEL;
      type: "host:dispose";
    };

const GUEST_MESSAGE_TYPES = new Set<GuestToHostMessage["type"]>([
  "guest:boot",
  "guest:ready",
  "guest:rpc-request",
  "guest:action",
  "guest:resize",
  "guest:error",
  "guest:invoke-response",
  "guest:pong",
  "guest:key",
  "guest:disposed",
]);

const ERROR_SOURCES = new Set<GuestErrorSource>(["init", "render", "runtime", "handler"]);
const HTTP_URL = /^https?:\/\//i;
const MAX_RESIZE_PX = 10_000;
const MAX_TEXT_LEN = 4096;

/** Cryptographic session token that works on both HTTPS and plain-HTTP contexts. */
export function createSessionToken(): string {
  const bytes = new Uint32Array(4);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 0xffffffff);
    }
  }
  return Array.from(bytes, (n) => n.toString(36).padStart(7, "0")).join("-");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function nonEmptyString(value: unknown, maxLen = MAX_TEXT_LEN): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLen;
}

const MAX_SURFACES_PER_KIND = 20;
const MAX_MANIFEST_ITEMS = 50;

function nonNegativeInt(value: unknown, max = MAX_SURFACES_PER_KIND): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
}

function parseManifest(raw: unknown): PluginManifestSnapshot | null {
  if (!isPlainObject(raw)) return null;
  if (!Array.isArray(raw.screens) || !Array.isArray(raw.sources) || !Array.isArray(raw.commands)) return null;
  if (
    raw.screens.length > MAX_MANIFEST_ITEMS ||
    raw.sources.length > MAX_MANIFEST_ITEMS ||
    raw.commands.length > MAX_MANIFEST_ITEMS
  ) {
    return null;
  }
  if (!nonNegativeInt(raw.settingsCount) || !nonNegativeInt(raw.cardsCount) || !nonNegativeInt(raw.controlsCount)) {
    return null;
  }

  const screens: RegisteredScreenMeta[] = [];
  for (const item of raw.screens) {
    if (!isPlainObject(item) || !nonEmptyString(item.id, 128) || !nonEmptyString(item.title, 256)) return null;
    if (item.sidebar !== undefined && typeof item.sidebar !== "boolean") return null;
    screens.push({
      id: item.id,
      title: item.title,
      ...(item.sidebar === undefined ? {} : { sidebar: item.sidebar }),
    });
  }

  const sources: RegisteredSourceMeta[] = [];
  for (const item of raw.sources) {
    if (!isPlainObject(item) || !nonEmptyString(item.id, 128) || !nonEmptyString(item.title, 256)) return null;
    sources.push({ id: item.id, title: item.title });
  }

  const commands: RegisteredCommandMeta[] = [];
  for (const item of raw.commands) {
    if (!isPlainObject(item) || !nonEmptyString(item.id, 128) || !nonEmptyString(item.title, 256)) return null;
    if (item.shortcut !== undefined && !nonEmptyString(item.shortcut, 128)) return null;
    if (item.screen !== undefined && !nonEmptyString(item.screen, 128)) return null;
    commands.push({
      id: item.id,
      title: item.title,
      ...(item.shortcut === undefined ? {} : { shortcut: item.shortcut }),
      ...(item.screen === undefined ? {} : { screen: item.screen }),
    });
  }

  const workbenchTabs: RegisteredWorkbenchTabMeta[] = [];
  if (raw.workbenchTabs !== undefined) {
    if (!Array.isArray(raw.workbenchTabs) || raw.workbenchTabs.length > MAX_MANIFEST_ITEMS) return null;
    for (const item of raw.workbenchTabs) {
      if (!isPlainObject(item) || !nonEmptyString(item.id, 128) || !nonEmptyString(item.title, 256)) return null;
      workbenchTabs.push({ id: item.id, title: item.title });
    }
  }

  const overlays: RegisteredOverlayMeta[] = [];
  if (raw.overlays !== undefined) {
    if (!Array.isArray(raw.overlays) || raw.overlays.length > MAX_MANIFEST_ITEMS) return null;
    for (const item of raw.overlays) {
      if (!isPlainObject(item) || !nonEmptyString(item.id, 128) || !nonEmptyString(item.title, 256)) return null;
      if (item.defaultCollapsed !== undefined && typeof item.defaultCollapsed !== "boolean") return null;
      overlays.push({
        id: item.id,
        title: item.title,
        ...(item.defaultCollapsed === undefined ? {} : { defaultCollapsed: item.defaultCollapsed }),
      });
    }
  }

  const toolRenderers: RegisteredToolRendererMeta[] = [];
  if (raw.toolRenderers !== undefined) {
    if (!Array.isArray(raw.toolRenderers) || raw.toolRenderers.length > MAX_MANIFEST_ITEMS) return null;
    for (const item of raw.toolRenderers) {
      if (!isPlainObject(item) || !nonEmptyString(item.id, 128) || !nonEmptyString(item.title, 256)) return null;
      if (!Array.isArray(item.toolNames) || item.toolNames.length === 0 || item.toolNames.length > MAX_MANIFEST_ITEMS) {
        return null;
      }
      const toolNames: string[] = [];
      for (const name of item.toolNames) {
        if (!nonEmptyString(name, 128)) return null;
        toolNames.push(name);
      }
      toolRenderers.push({ id: item.id, title: item.title, toolNames });
    }
  }

  const sidebarBadges: RegisteredSidebarBadgeMeta[] = [];
  if (raw.sidebarBadges !== undefined) {
    if (!Array.isArray(raw.sidebarBadges) || raw.sidebarBadges.length > MAX_MANIFEST_ITEMS) return null;
    for (const item of raw.sidebarBadges) {
      if (!isPlainObject(item) || !nonEmptyString(item.id, 128) || !nonEmptyString(item.title, 256)) return null;
      sidebarBadges.push({ id: item.id, title: item.title });
    }
  }

  return {
    screens,
    settingsCount: raw.settingsCount,
    cardsCount: raw.cardsCount,
    controlsCount: raw.controlsCount,
    sources,
    commands,
    workbenchTabs,
    overlays,
    toolRenderers,
    sidebarBadges,
  };
}

/**
 * Validates and narrows an untrusted MessageEvent payload against the allowlisted guest protocol.
 * Returns null for any message with a mismatched channel, token, type, or field shape.
 */
export function parseGuestMessage(data: unknown, expectedToken: string): GuestToHostMessage | null {
  if (!expectedToken || !isPlainObject(data)) return null;
  if (data.channel !== PLUGIN_SANDBOX_CHANNEL) return null;
  if (data.token !== expectedToken) return null;
  if (typeof data.type !== "string" || !GUEST_MESSAGE_TYPES.has(data.type as GuestToHostMessage["type"])) {
    return null;
  }

  switch (data.type) {
    case "guest:boot":
      return { channel: PLUGIN_SANDBOX_CHANNEL, token: expectedToken, type: "guest:boot" };

    case "guest:ready": {
      const manifest = parseManifest(data.manifest);
      if (!manifest) return null;
      return { channel: PLUGIN_SANDBOX_CHANNEL, token: expectedToken, type: "guest:ready", manifest };
    }

    case "guest:rpc-request": {
      if (!nonEmptyString(data.callId, 128) || !nonEmptyString(data.name, 256)) return null;
      return {
        channel: PLUGIN_SANDBOX_CHANNEL,
        token: expectedToken,
        type: "guest:rpc-request",
        callId: data.callId,
        name: data.name,
        ...(Object.hasOwn(data, "input") ? { input: data.input } : {}),
      };
    }

    case "guest:action": {
      switch (data.action) {
        case "openScreen":
          if (!nonEmptyString(data.screenId, 128)) return null;
          return {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token: expectedToken,
            type: "guest:action",
            action: "openScreen",
            screenId: data.screenId,
          };
        case "openChat":
          if (!nonEmptyString(data.agentId, 256)) return null;
          return {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token: expectedToken,
            type: "guest:action",
            action: "openChat",
            agentId: data.agentId,
          };
        case "openUrl":
          if (!nonEmptyString(data.url, 2048) || !HTTP_URL.test(data.url)) return null;
          return {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token: expectedToken,
            type: "guest:action",
            action: "openUrl",
            url: data.url,
          };
        case "toast":
          if (typeof data.text !== "string") return null;
          return {
            channel: PLUGIN_SANDBOX_CHANNEL,
            token: expectedToken,
            type: "guest:action",
            action: "toast",
            text: data.text.slice(0, 300),
          };
        default:
          return null;
      }
    }

    case "guest:resize": {
      if (typeof data.height !== "number" || !Number.isFinite(data.height) || data.height < 0 || data.height > MAX_RESIZE_PX) {
        return null;
      }
      if (
        data.width !== undefined &&
        (typeof data.width !== "number" || !Number.isFinite(data.width) || data.width < 0 || data.width > MAX_RESIZE_PX)
      ) {
        return null;
      }
      return {
        channel: PLUGIN_SANDBOX_CHANNEL,
        token: expectedToken,
        type: "guest:resize",
        height: Math.ceil(data.height),
        ...(data.width === undefined ? {} : { width: Math.ceil(data.width) }),
      };
    }

    case "guest:error": {
      if (typeof data.message !== "string") return null;
      if (typeof data.source !== "string" || !ERROR_SOURCES.has(data.source as GuestErrorSource)) return null;
      return {
        channel: PLUGIN_SANDBOX_CHANNEL,
        token: expectedToken,
        type: "guest:error",
        message: data.message.slice(0, MAX_TEXT_LEN),
        fatal: data.fatal === true,
        source: data.source as GuestErrorSource,
      };
    }

    case "guest:invoke-response": {
      if (!nonEmptyString(data.callId, 128) || typeof data.ok !== "boolean") return null;
      if (data.ok) {
        return {
          channel: PLUGIN_SANDBOX_CHANNEL,
          token: expectedToken,
          type: "guest:invoke-response",
          callId: data.callId,
          ok: true,
          result: data.result,
        };
      }
      if (typeof data.error !== "string") return null;
      return {
        channel: PLUGIN_SANDBOX_CHANNEL,
        token: expectedToken,
        type: "guest:invoke-response",
        callId: data.callId,
        ok: false,
        error: data.error.slice(0, MAX_TEXT_LEN),
      };
    }

    case "guest:pong": {
      if (typeof data.pingId !== "number" || !Number.isInteger(data.pingId) || data.pingId < 0) return null;
      return {
        channel: PLUGIN_SANDBOX_CHANNEL,
        token: expectedToken,
        type: "guest:pong",
        pingId: data.pingId,
      };
    }

    case "guest:key": {
      if (!isPlainObject(data.key)) return null;
      const k = data.key;
      if (!nonEmptyString(k.key, 32) || typeof k.code !== "string" || k.code.length > 64) return null;
      if (
        typeof k.ctrlKey !== "boolean" ||
        typeof k.metaKey !== "boolean" ||
        typeof k.shiftKey !== "boolean" ||
        typeof k.altKey !== "boolean" ||
        typeof k.repeat !== "boolean"
      ) {
        return null;
      }
      const isFunctionKey = /^F([1-9]|1[0-2])$/.test(k.key);
      if (!k.metaKey && !k.ctrlKey && !k.altKey && !isFunctionKey && k.key !== "Escape") return null;
      return {
        channel: PLUGIN_SANDBOX_CHANNEL,
        token: expectedToken,
        type: "guest:key",
        key: {
          key: k.key,
          code: k.code,
          ctrlKey: k.ctrlKey,
          metaKey: k.metaKey,
          shiftKey: k.shiftKey,
          altKey: k.altKey,
          repeat: k.repeat,
        },
      };
    }

    case "guest:disposed":
      return { channel: PLUGIN_SANDBOX_CHANNEL, token: expectedToken, type: "guest:disposed" };

    default:
      return null;
  }
}
