/** Unsent prompt drafts and active new-chat drafts persisted per host on this device. */
import { readEntries } from "./sheet-draft";
import { ChatSessionProviderSchema, PermissionModeSchema } from "@gomsoon/protocol";
import { draftReplies, readReplies } from "../components/passage-replies";
import { draftText, type PromptDraft } from "../components/prompt-choices";
import type { PendingChatDraft } from "./pending-draft";

export const MAX_STORED_PROMPT_DRAFTS = 100;

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

interface StoredDraftEntry {
  draft: PromptDraft;
  updatedAt: number;
}

interface StoredDraftEnvelope {
  v: 1;
  entries: Record<string, StoredDraftEntry>;
}

export function deviceStorage(): DraftStorage | undefined {
  try {
    return typeof globalThis.localStorage === "undefined" ? undefined : globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function writeCappedEnvelope<T extends { updatedAt: number }>(
  storageKey: string,
  entries: [string, T][],
  storage: DraftStorage | undefined,
  maxEntries = MAX_STORED_PROMPT_DRAFTS,
): void {
  if (!storage) return;
  if (entries.length === 0) {
    try {
      storage.removeItem?.(storageKey);
    } catch {
      // Storage may be blocked.
    }
    return;
  }
  const sorted = [...entries].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  let trimmed = sorted.slice(0, maxEntries);
  while (trimmed.length > 0) {
    try {
      storage.setItem(storageKey, JSON.stringify({ v: 1, entries: Object.fromEntries(trimmed) }));
      return;
    } catch {
      if (trimmed.length === 1) return;
      trimmed = trimmed.slice(0, Math.max(1, Math.floor(trimmed.length / 2)));
    }
  }
}

function hostScope(hostKey: string | null): string {
  return hostKey ? `host.${hostKey}` : "local";
}

function promptDraftsKey(hostKey: string | null): string {
  return `gomsoon.promptDrafts.v1.${hostScope(hostKey)}`;
}

function pendingDraftKey(hostKey: string | null): string {
  return `gomsoon.pendingDraft.v1.${hostScope(hostKey)}`;
}

function parsePromptDraft(value: unknown): PromptDraft | null {
  if (typeof value === "string") {
    return value.length > 0 ? value : null;
  }
  if (!value || typeof value !== "object") return null;
  const candidate = value as { text?: unknown; skills?: unknown; entries?: unknown; replies?: unknown };
  if (typeof candidate.text !== "string") return null;
  if (!Array.isArray(candidate.skills)) return null;
  const skills: { start: number; name: string }[] = [];
  let prevEnd = 0;
  for (const item of candidate.skills) {
    if (!item || typeof item !== "object") return null;
    const pick = item as { start?: unknown; name?: unknown };
    if (
      typeof pick.start !== "number" ||
      !Number.isInteger(pick.start) ||
      pick.start < prevEnd ||
      typeof pick.name !== "string" ||
      pick.name.length === 0 ||
      pick.start + 1 + pick.name.length > candidate.text.length
    ) {
      return null;
    }
    skills.push({ start: pick.start, name: pick.name });
    prevEnd = pick.start + 1 + pick.name.length;
  }
  const entries = readEntries(candidate.entries, candidate.text);
  const replies = readReplies(candidate.replies);
  const pairs = replies.length ? { replies } : undefined;
  if (entries.length) return { text: candidate.text, skills, entries, ...pairs };
  if (pairs) return { text: candidate.text, skills, ...pairs };
  if (!candidate.text) return null;
  return skills.length > 0 ? { text: candidate.text, skills } : candidate.text;
}

function draftsEqual(a: PromptDraft, b: PromptDraft): boolean {
  if (a === b) return true;
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (a.entries !== b.entries || a.replies !== b.replies) return false;
  if (a.text !== b.text || a.skills.length !== b.skills.length) return false;
  for (let i = 0; i < a.skills.length; i++) {
    if (a.skills[i]!.start !== b.skills[i]!.start || a.skills[i]!.name !== b.skills[i]!.name) {
      return false;
    }
  }
  return true;
}

function readStoredEntries(
  hostKey: string | null,
  storage: DraftStorage | undefined,
): Record<string, StoredDraftEntry> {
  try {
    const raw = storage?.getItem(promptDraftsKey(hostKey));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const entries = (parsed as { entries?: unknown }).entries;
    if (!entries || typeof entries !== "object") return {};
    const valid: Record<string, StoredDraftEntry> = {};
    for (const [key, entry] of Object.entries(entries as Record<string, unknown>)) {
      if (!key || !entry || typeof entry !== "object") continue;
      const record = entry as { draft?: unknown; updatedAt?: unknown };
      const draft = parsePromptDraft(record.draft);
      if (!draft) continue;
      const updatedAt =
        typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
          ? record.updatedAt
          : 0;
      valid[key] = { draft, updatedAt };
    }
    return valid;
  } catch {
    return {};
  }
}

export function loadPromptDrafts(
  hostKey: string | null,
  storage: DraftStorage | undefined = deviceStorage(),
): Record<string, PromptDraft> {
  const entries = readStoredEntries(hostKey, storage);
  const drafts: Record<string, PromptDraft> = {};
  for (const [key, entry] of Object.entries(entries)) {
    drafts[key] = entry.draft;
  }
  return drafts;
}

const seenEntriesByStorage = new WeakMap<DraftStorage, Map<string, Map<string, StoredDraftEntry>>>();

function getSeenEntries(
  hostKey: string | null,
  storage: DraftStorage,
): Map<string, StoredDraftEntry> {
  let byKey = seenEntriesByStorage.get(storage);
  if (!byKey) {
    byKey = new Map();
    seenEntriesByStorage.set(storage, byKey);
  }
  const storageKey = promptDraftsKey(hostKey);
  let entries = byKey.get(storageKey);
  if (!entries) {
    entries = new Map(Object.entries(readStoredEntries(hostKey, storage)));
    byKey.set(storageKey, entries);
  }
  return entries;
}

export function savePromptDrafts(
  hostKey: string | null,
  drafts: Record<string, PromptDraft>,
  storage: DraftStorage | undefined = deviceStorage(),
  now: () => number = Date.now,
): void {
  if (!storage) return;
  const storageKey = promptDraftsKey(hostKey);
  const seen = getSeenEntries(hostKey, storage);
  const next: [string, StoredDraftEntry][] = [];
  const activeKeys = new Set<string>();

  for (const [key, draft] of Object.entries(drafts)) {
    const empty = typeof draft === "string" || (!draft.entries?.length && !draftReplies(draft).length);
    if (!key || (draftText(draft).length === 0 && empty)) continue;
    activeKeys.add(key);
    const prev = seen.get(key);
    const updatedAt = prev && draftsEqual(prev.draft, draft) ? prev.updatedAt : now();
    const entry: StoredDraftEntry = { draft, updatedAt };
    seen.set(key, entry);
    next.push([key, entry]);
  }
  for (const key of seen.keys()) {
    if (!activeKeys.has(key)) seen.delete(key);
  }

  writeCappedEnvelope(storageKey, next, storage);
}

export function loadPendingDraft(
  hostKey: string | null,
  storage: DraftStorage | undefined = deviceStorage(),
): PendingChatDraft | null {
  try {
    const raw = storage?.getItem(pendingDraftKey(hostKey));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Record<string, unknown>;
    if (typeof candidate.key !== "string" || candidate.key.length === 0) return null;
    if (candidate.workspaceId !== null && typeof candidate.workspaceId !== "string") return null;
    const provider = ChatSessionProviderSchema.safeParse(candidate.provider).data;
    if (!provider) return null;
    const mode = PermissionModeSchema.safeParse(candidate.mode).data;
    const model = typeof candidate.model === "string" && candidate.model ? candidate.model : undefined;
    const reasoningEffort =
      typeof candidate.reasoningEffort === "string" && candidate.reasoningEffort
        ? candidate.reasoningEffort
        : undefined;
    return {
      key: candidate.key,
      workspaceId: candidate.workspaceId,
      ...(candidate.newWorktreeOnSend === true ? { newWorktreeOnSend: true as const } : {}),
      provider,
      ...(model !== undefined ? { model } : {}),
      ...(typeof candidate.speed === "string" ? { speed: candidate.speed } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(mode !== undefined ? { mode } : {}),
    };
  } catch {
    return null;
  }
}

export function savePendingDraft(
  hostKey: string | null,
  draft: PendingChatDraft | null,
  storage: DraftStorage | undefined = deviceStorage(),
): void {
  if (!storage) return;
  const storageKey = pendingDraftKey(hostKey);
  try {
    if (!draft) storage.removeItem(storageKey);
    else storage.setItem(storageKey, JSON.stringify(draft));
  } catch {
    // Storage may be full or blocked.
  }
}
