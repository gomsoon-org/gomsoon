import { z } from "zod";
import { REMOTE_HOST_STORAGE_KEY, parseStoredRemoteHost, type StoredRemoteHost } from "./remote-client";

const attentionSchema = z.object({
  incomplete: z.boolean().optional(),
  pending: z.array(z.tuple([z.string(), z.string()])),
  done: z.array(z.tuple([z.string(), z.string()])),
});
export type Attention = z.infer<typeof attentionSchema>;
type Summary = {
  sessionId: string;
  updatedAt?: string;
  activeTurnId?: string | null;
  pendingPermissions?: { id: string }[];
  sidebarOutcome?: string;
  archivedAt?: string | null;
};

export function reconcile(previous: Attention | null, rows: Summary[]) {
  const pending: Attention["pending"] = [];
  const done: Attention["done"] = [];
  const known = new Map(previous?.done);
  let finished = 0;
  for (const row of rows) {
    if (row.archivedAt) continue;
    for (const item of row.pendingPermissions ?? []) pending.push([item.id, row.sessionId]);
    if (!row.activeTurnId && row.sidebarOutcome === "done") {
      done.push([row.sessionId, row.updatedAt ?? ""]);
      if (previous && known.get(row.sessionId) !== (row.updatedAt ?? "")) finished++;
    }
  }
  const approvals = pending.filter(
    ([id, chat]) => !previous?.pending.some(([p, c]) => p === id && c === chat)
  );
  return { state: { pending, done }, approvals, finished };
}

export function selectComputer(keys: string[], preferred: string | null) {
  if (preferred) return keys.includes(preferred) ? preferred : "";
  return keys.length === 1 ? keys[0]! : "";
}

export const desktopMac =
  typeof window !== "undefined" && !!(window as { gomsoonDesktop?: unknown }).gomsoonDesktop;
const prefix = "gomsoon.mac.";
export const paused = (key: string) => localStorage.getItem(prefix + "paused." + key) === "yes";
export function setPaused(key: string, pause: boolean) {
  if (pause) localStorage.setItem(prefix + "paused." + key, "yes");
  else localStorage.removeItem(prefix + "paused." + key);
}
const registry = prefix + "hosts";
const preference = prefix + "default";
const intent = prefix + "open";
export const localKey = "local";
export const computerKey = (host: StoredRemoteHost | null) => host?.keyFingerprint ?? localKey;
export const activeComputer = desktopMac
  ? computerKey(parseStoredRemoteHost(localStorage.getItem(REMOTE_HOST_STORAGE_KEY)))
  : localKey;

// Device IDs are issued by each daemon. Two separate Macs can issue the same ID.
export function macStorage(key: string) {
  // The fingerprint remains stable when the same Mac issues a new device ID.
  // Keep draft types separate and leave the snapshot's device check intact.
  const scoped = (item: string) => prefix + key + "." +
    item.replace(/^(gomsoon\.(?:promptDrafts|pendingDraft)\.v1\.host)\..+$/, "$1");
  return {
    getItem: (item: string) => localStorage.getItem(scoped(item)),
    setItem: (item: string, value: string) => localStorage.setItem(scoped(item), value),
    removeItem: (item: string) => localStorage.removeItem(scoped(item)),
  };
}
function scopedStorage() {
  if (!desktopMac || activeComputer === localKey) return undefined;
  const storage = macStorage(activeComputer);
  // The single-host release kept drafts under just the device ID. Migrate only
  // the pre-existing active pairing, before any new link can be redeemed.
  if (!localStorage.getItem(registry)) {
    const host = parseStoredRemoteHost(localStorage.getItem(REMOTE_HOST_STORAGE_KEY));
    if (host) {
      for (const item of [
        "gomsoon.remoteSnapshot.v1",
        "gomsoon.promptDrafts.v1.host." + host.deviceId,
        "gomsoon.pendingDraft.v1.host." + host.deviceId,
      ]) {
        const old = localStorage.getItem(item);
        if (old !== null && storage.getItem(item) === null) storage.setItem(item, old);
      }
      localStorage.setItem(registry, JSON.stringify([host]));
    }
  }
  return storage;
}
export const activeStorage = scopedStorage();

function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}
export function computers(): StoredRemoteHost[] {
  if (!desktopMac) return [];
  const saved = read(registry);
  const hosts = new Map<string, StoredRemoteHost>();
  for (const entry of Array.isArray(saved) ? saved : []) {
    const host = parseStoredRemoteHost(JSON.stringify(entry));
    if (host) hosts.set(computerKey(host), host);
  }
  const active = parseStoredRemoteHost(localStorage.getItem(REMOTE_HOST_STORAGE_KEY));
  if (active) hosts.set(computerKey(active), active);
  return [...hosts.values()];
}
export function saveComputer(host: StoredRemoteHost) {
  setPaused(computerKey(host), false);
  const others = computers().filter((h) => computerKey(h) !== computerKey(host));
  localStorage.setItem(registry, JSON.stringify([...others, host]));
}
export function preferredComputer() {
  return desktopMac ? localStorage.getItem(preference) : null;
}
export function setPreferredComputer(key: string) {
  if (key) localStorage.setItem(preference, key);
  else localStorage.removeItem(preference);
}
export function readAttention(key: string) {
  return attentionSchema.safeParse(read(prefix + "attention." + key)).data ?? null;
}
export function saveAttention(key: string, value: Attention) {
  localStorage.setItem(prefix + "attention." + key, JSON.stringify(value));
}

type Open = { folder?: boolean; chat?: string; settings?: boolean };
export function takeIntent(): Open {
  if (!desktopMac) return {};
  const raw = sessionStorage.getItem(intent);
  sessionStorage.removeItem(intent);
  if (!raw) return {};
  try {
    const data = JSON.parse(raw);
    return data?.key === activeComputer ? data : {};
  } catch {
    return {};
  }
}

// Each document owns one immutable request destination. A late callback from
// the previous tab can never submit a command using the newly selected client.
export function openComputer(key: string, target: Open = {}) {
  const roster = computers();
  const host = roster.find((h) => computerKey(h) === key);
  if ((!host && key !== localKey) || paused(key)) return;
  localStorage.setItem(registry, JSON.stringify(roster));
  sessionStorage.setItem(intent, JSON.stringify({ key, ...target }));
  if (host) localStorage.setItem(REMOTE_HOST_STORAGE_KEY, JSON.stringify(host));
  else localStorage.removeItem(REMOTE_HOST_STORAGE_KEY);
  window.location.reload();
}
export function forgetComputer(key: string) {
  const remaining = computers().filter((h) => computerKey(h) !== key);
  localStorage.setItem(registry, JSON.stringify(remaining));
  if (preferredComputer() === key) setPreferredComputer("");
  localStorage.removeItem(prefix + "attention." + key);
  setPaused(key, false);
  macStorage(key).removeItem("gomsoon.remoteSnapshot.v1");
  if (key === activeComputer) localStorage.removeItem(REMOTE_HOST_STORAGE_KEY);
}

export const opening = takeIntent();
