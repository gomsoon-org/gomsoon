import { useEffect, useRef, useState } from "react";
import type { TeamEvent } from "@gomsoon/protocol";
import { call, replayOwned, teamBridge, type Session, type TeamStatus } from "./client";

type Chat = Extract<Extract<TeamEvent, { type: "chat" }>["body"], { of: "chat" }>;
export type Target = { tree: string; chat: string };
export type TeamProject = Session & {
  name: string;
  ids: string[];
  chats: Chat[];
  running: ReadonlySet<string>;
  unavailable?: "Disconnected" | "Retry" | "Loading…";
  open: (target?: Target) => void;
  manage: () => void;
};
export type TeamNavigation = {
  projects: TeamProject[];
  retry: () => void;
  selected?: Session & { target?: Target };
};

export type OwnerHistory = {
  events: TeamEvent[];
  append: (page: TeamEvent[]) => void;
};

type Index = {
  ownerHistory?: OwnerHistory;
  runs: Map<string, { seq: number; chat: string; active: boolean }>;
  owner: boolean;
  loading: boolean;
  chats: Map<string, { seq: number; body: Chat }>;
  error?: boolean;
  opened?: boolean;
};

// The host already reads the full log to build the index. Reuse its contiguous
// prefix for this connection only. Never retain a guest's replay here.
export function useTeamIndex(status: TeamStatus | null, enabled: boolean, retry: number) {
  const sessions = JSON.stringify(!enabled || !status ? [] : [
    ...status.owned.filter(o => !o.ended).map(o => ({ share: o.share, owner: true })),
    ...status.shares.filter(s => s.connected && !s.leaving).map(s => ({ share: s.share, owner: false })),
  ]);
  const [index, setIndex] = useState(new Map<string, Index>());
  const active = useRef(new Map<string, Index>());
  useEffect(() => {
    const entries = active.current;
    return () => {
      for (const [share, entry] of entries) if (entry.owner) closeOwner(share);
      entries.clear();
    };
  }, []);
  useEffect(() => {
    const current: Session[] = JSON.parse(sessions);
    const entries = active.current;
    const publish = () => setIndex(new Map(entries));
    for (const [share, entry] of entries) {
      if (!entry.error && current.some(s => s.share === share && s.owner === entry.owner)) continue;
      entries.delete(share);
      if (entry.owner) closeOwner(share);
    }
    function receive(entry: Index, events: TeamEvent[]) {
      let changed = false;
      for (const event of events) {
        if (entry.ownerHistory && event.seq === entry.ownerHistory.events.length + 1)
          entry.ownerHistory.events.push(event);
        if (event.type === "state" && event.body.of === "run") {
          const { run, chat, state } = event.body;
          if ((entry.runs.get(run)?.seq ?? -1) < event.seq) {
            entry.runs.set(run, { seq: event.seq, chat, active: state === "running" || state === "queued" });
            changed = true;
          }
        }
        if (event.type !== "chat" || event.body.of !== "chat") continue;
        const body = event.body;
        if ((entry.chats.get(body.chat)?.seq ?? -1) >= event.seq) continue;
        entry.chats.set(body.chat, { seq: event.seq, body });
        changed = true;
      }
      if (changed && !entry.loading) publish();
    }
    const off = current.length ? teamBridge()?.onUpdate(u => {
      if (u.type !== "message" && u.type !== "owner") return;
      const entry = entries.get(u.share);
      if (entry && entry.owner === (u.type === "owner") && u.message.share === u.share && "seq" in u.message)
        receive(entry, [u.message]);
    }) : undefined;
    for (const { share, owner } of current) {
      if (entries.has(share)) continue;
      const entry: Index = { owner, loading: true, runs: new Map(), chats: new Map() };
      entries.set(share, entry);
      const live = () => entries.get(share) === entry;
      void (async () => {
        try {
          if (owner) {
            entry.ownerHistory = { events: [], append: page => { if (live()) receive(entry, page); } };
            await call("owner.open", { share });
            if (!live()) return;
            entry.opened = true;
            publish();
            await replayOwned(share, page => receive(entry, page), live);
          } else {
            await call("replay", { share });
          }
        } catch {
          entry.error = true;
        } finally {
          entry.loading = false;
          if (live()) publish();
        }
      })();
    }
    publish();
    return off;
  }, [sessions, retry]);
  return index;
}

function closeOwner(share: string) {
  void call("owner.close", { share }).catch(() => {});
}
