import { ChatFrameReader, type ChatSessionState, type RemoteSessionCursor } from "@gomsoon/protocol";
import { useSyncExternalStore } from "react";
import {
  RemoteRelayClient,
  REMOTE_HOST_STORAGE_KEY,
  sharedRemoteClient,
  type StoredRemoteHost,
} from "./remote-client";
import { checkRemoteMessage, readSessionPage } from "./remote-messages";
import {
  activeComputer,
  computerKey,
  computers,
  desktopMac,
  forgetComputer,
  localKey,
  openComputer,
  paused,
  setPaused,
  readAttention,
  reconcile,
  saveAttention,
  type Attention,
} from "./mac-hosts";

type Computer = { key: string; name: string; online: boolean; approvals: number };
const listeners = new Set<() => void>();
let machines: Computer[] = [];
export function pauseComputer(key: string, pause: boolean) {
  setPaused(key, pause);
  openComputer(key === activeComputer && pause ? localKey : activeComputer, { settings: true });
}
export { paused };
function update(key: string, patch: Partial<Computer>) {
  machines = machines.map((m) => (m.key === key ? { ...m, ...patch } : m));
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const snapshot = () => machines;
export function useComputers() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

type RemoteTarget = { key: string; chat?: string };
const bridge = (
  globalThis as {
    gomsoonDesktop?: {
      remoteAlert?: (message: RemoteTarget & { name: string; count?: number }) => Promise<unknown>;
      onRemoteTarget?: (callback: (target: RemoteTarget) => void) => () => void;
    };
  }
).gomsoonDesktop;

export function onRemoteTarget(show: (chat: string) => void) {
  return bridge?.onRemoteTarget?.(({ key, chat }) => {
    if (!computers().some((h) => computerKey(h) === key) || paused(key)) return;
    if (key !== activeComputer) openComputer(key, { chat });
    else if (chat) show(chat);
  });
}

function notify(key: string, chat?: string, count?: number) {
  const machine = machines.find((m) => m.key === key);
  if (!machine || key === localKey) return;
  void bridge?.remoteAlert?.({ key, name: machine.name, chat, count }).catch(() => {});
}

// Keep only IDs for recovery. Other Macs' conversations never enter the foreground store.
export function watchAttention(key: string, client?: RemoteRelayClient) {
  let state = readAttention(key);
  let generation = 0;
  let changed = new Set<string>();
  function commit(next: Attention) {
    const previous = state;
    state = next;
    if (JSON.stringify(next) === JSON.stringify(previous)) return;
    if (next.pending.length !== previous?.pending.length) update(key, { approvals: next.pending.length });
    try {
      saveAttention(key, next);
    } catch {
      /* Continue with in-memory state. */
    }
    for (const [id, chat] of next.pending) {
      if (!previous?.pending.some(([p, c]) => p === id && c === chat)) notify(key, chat);
    }
  }
  async function hello(rows: ChatSessionState[], cursor?: RemoteSessionCursor | null) {
    const token = ++generation;
    const baseline = state?.incomplete ? null : state;
    changed = new Set();
    const list = [...rows];
    let retries = 0;
    while (cursor && client) {
      const path = "/api/sessions/page?chats=" + cursor.chats + "&imported=" + cursor.imported;
      let page;
      try {
        page = readSessionPage(await client.requestJson(path));
      } catch {
        if (token !== generation) return;
        // Keep the received approvals and leave unvisited pages intact until retry.
        const partial = reconcile(
          null,
          list.filter((row) => !changed.has(row.sessionId))
        ).state;
        const seen = new Set(list.filter((r) => !changed.has(r.sessionId)).map((r) => r.sessionId));
        commit({
          incomplete: !baseline,
          pending: [...partial.pending, ...(state?.pending.filter(([, id]) => !seen.has(id)) ?? [])],
          done: state?.done ?? [],
        });
        // A missed page must not interrupt an approval or a running RPC.
        if (++retries > 2) return;
        await new Promise((resolve) => setTimeout(resolve, 2500 * retries));
        if (token !== generation || !client.isConnected()) return;
        continue;
      }
      if (token !== generation) return;
      list.push(...page.chatSessions);
      if (page.next && page.next.chats <= cursor.chats) break;
      cursor = page.next;
    }
    const distinct = new Map(list.map((r) => [r.sessionId, r]));
    const result = reconcile(
      baseline,
      [...distinct.values()].filter((r) => !changed.has(r.sessionId))
    );
    if (state) {
      result.state.pending.push(...state.pending.filter(([, c]) => changed.has(c)));
      result.state.done.push(...state.done.filter(([c]) => changed.has(c)));
    }
    commit(result.state);
    if (result.finished) notify(key, undefined, result.finished);
  }
  return {
    onStatusChange(online: boolean) {
      if (!online) generation++;
      update(key, { online });
    },
    onDaemonMessage(raw: Record<string, unknown>) {
      if (
        ![
          "hello",
          "chat_session_updated",
          "chat_permission_requested",
          "chat_permission_resolved",
          "chat_turn_finished",
          "chat_session_deleted",
        ].includes(String(raw.type))
      )
        return;
      const m = checkRemoteMessage(raw).message;
      if (!m) return;
      if (m.type === "hello") {
        if (Array.isArray(m.chatSessions))
          void hello(m.chatSessions, m.nextSessions as RemoteSessionCursor).catch(() => {});
        return;
      }
      const row = m.type === "chat_session_updated" ? (m.session as ChatSessionState) : undefined;
      const permission =
        m.type === "chat_permission_requested"
          ? (m.permission as { id: string; sessionId: string })
          : undefined;
      const id = row?.sessionId ?? permission?.sessionId ?? m.sessionId;
      if (typeof id !== "string") return;
      changed.add(id);
      const next: Attention = {
        ...(state?.incomplete ? { incomplete: true } : {}),
        pending: state?.pending.filter(([, c]) => c !== id) ?? [],
        done: state?.done.filter(([c]) => c !== id) ?? [],
      };
      if (row) {
        const one = reconcile(null, [row]).state;
        next.pending.push(...one.pending);
        next.done.push(...one.done);
      } else if (permission || m.type === "chat_permission_resolved") {
        next.pending.push(
          ...(state?.pending.filter(([p, c]) => c === id && p !== (permission?.id ?? m.permissionId)) ?? [])
        );
        if (permission) next.pending.push([permission.id, id]);
      }
      commit(next);
    },
  };
}

function observeLocal() {
  const listener = watchAttention(localKey);
  function connect() {
    const frames = new ChatFrameReader();
    const url = new URL("/ws?chatPatches=1", location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    ws.onopen = () => listener.onStatusChange(true);
    ws.onmessage = (event) => {
      try {
        const message = frames.read(JSON.parse(event.data));
        if (message) listener.onDaemonMessage(message);
        else ws.close();
      } catch {
        ws.close();
      }
    };
    ws.onclose = () => {
      listener.onStatusChange(false);
      setTimeout(connect, 3000);
    };
  }
  connect();
}

let foreground: ReturnType<typeof watchAttention> | undefined;
export function observeForeground(message: Record<string, unknown>) {
  if (!desktopMac) return;
  foreground ??= watchAttention(activeComputer, activeComputer === localKey ? undefined : sharedRemoteClient);
  foreground.onDaemonMessage(message);
}

function monitor(host: StoredRemoteHost) {
  const key = computerKey(host);
  if (paused(key)) return;
  const client =
    key === activeComputer
      ? sharedRemoteClient
      : new RemoteRelayClient({
          storage: {
            getItem: (k) => (k === REMOTE_HOST_STORAGE_KEY ? JSON.stringify(host) : null),
            setItem: () => {},
            removeItem: () => {},
          },
        });
  client.subscribe({
    ...(key === activeComputer
      ? {
          onStatusChange: (online: boolean) => {
            foreground ??= watchAttention(key, client);
            foreground.onStatusChange(online);
          },
        }
      : watchAttention(key, client)),
    onHostChange(value) {
      if (value) return;
      forgetComputer(key);
      machines = machines.filter((m) => m.key !== key);
      listeners.forEach((fn) => fn());
    },
  });
}

export function startComputers() {
  if (!desktopMac || machines.length) return;
  const hosts = computers();
  machines = [
    {
      key: localKey,
      name: "This Mac",
      online: true,
      approvals: readAttention(localKey)?.pending.length ?? 0,
    },
    ...hosts.map((h) => ({
      key: computerKey(h),
      name:
        hosts.some((other) => other !== h && other.hostName === h.hostName) || h.hostName === "This Mac"
          ? h.keyFingerprint.slice(-6) + " · " + h.hostName
          : h.hostName,
      online: false,
      approvals: readAttention(computerKey(h))?.pending.length ?? 0,
    })),
  ];
  if (activeComputer !== localKey) observeLocal();
  hosts.forEach(monitor);
  listeners.forEach((fn) => fn());
}
