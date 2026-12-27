import { getEventCoordinates } from "@dnd-kit/utilities";
import { applyStoredOrdering, type WorkspaceSummary } from "@gomsoon/protocol";
import { useEffect, useRef, useState } from "react";
import { branchLabel, type GitPlace } from "./repoBlocks";
import { FolderIcon } from "./SidebarIcons";
import type { SidebarSyncController } from "./useDaemonSidebarSync";
import { useBackHandler } from "../lib/back-stack";

export type Destination = { projectId: string | null } | { create: true } | { pin: true };
export type MoveChat = (chat: WorkspaceSummary, target: Destination) => void;

export function useChatDestinations(onMove: MoveChat | undefined) {
  const [chat, setChat] = useState<WorkspaceSummary | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const pinDrop = useRef<HTMLButtonElement>(null);
  const sensor = useRef<AbortController | null>(null);
  const hovered = useRef<HTMLButtonElement | null>(null);
  const point = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => () => sensor.current?.abort(), []);

  function cancel() {
    sensor.current?.abort();
    sensor.current = null;
    point.current = null;
    hovered.current?.removeAttribute("data-over");
    hovered.current = null;
    setChat(null);
  }
  useBackHandler(!!chat, cancel);

  function targetAt(x: number, y: number) {
    const button = document.elementFromPoint(x, y)?.closest("button");
    if (!button || button.disabled) return null;
    return panel.current?.contains(button) || pinDrop.current === button ? button : null;
  }

  useEffect(() => {
    if (!chat || !panel.current) return;
    if (!sensor.current) {
      panel.current.querySelector("button")?.focus();
      return;
    }
    // The original list stays mounted for the sensor. Scroll the shorter destination
    // list independently, including while the user holds still at either edge.
    let frame: number;
    function track() {
      const node = panel.current;
      if (!node) return;
      if (!point.current) {
        frame = requestAnimationFrame(track);
        return;
      }
      const { x, y } = point.current;
      const rect = node.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        if (y < rect.top + 24) node.scrollTop -= 6;
        if (y > rect.bottom - 24) node.scrollTop += 6;
      }
      const next = targetAt(x, y);
      if (hovered.current !== next) {
        hovered.current?.removeAttribute("data-over");
        next?.setAttribute("data-over", "true");
        hovered.current = next;
      }
      frame = requestAnimationFrame(track);
    }
    track();
    return () => cancelAnimationFrame(frame);
  }, [chat]);

  return {
    chat, panel, pinDrop, cancel, open: setChat,
    choose(target: Destination) {
      if (chat) onMove?.(chat, target);
      cancel();
    },
    start(ws: WorkspaceSummary, event: Event, list: HTMLElement, manual: boolean) {
      if (!onMove || ws.archived || !getEventCoordinates(event)) return;
      sensor.current?.abort();
      sensor.current = new AbortController();
      const { signal } = sensor.current;
      // Use viewport coordinates even when sortable transforms are vertical or
      // the source list has scrolled. Keyboard sorting stays with dnd-kit.
      function trackPointer(e: Event) {
        const pos = getEventCoordinates(e);
        if (!pos) return;
        if (!point.current) {
          const rect = list.getBoundingClientRect();
          if (manual && pos.y >= rect.top && pos.y <= rect.bottom) return;
          if (manual) setChat(ws);
        }
        point.current = pos;
      }
      window.addEventListener("mousemove", trackPointer, { capture: true, signal });
      window.addEventListener("touchmove", trackPointer, { capture: true, signal });
      // A long press alone must never drop a chat on a newly exposed row.
      if (!manual) setChat(ws);
    },
    end(cancelled: boolean) {
      if (!sensor.current) return false;
      const moving = !!point.current;
      if (!cancelled && chat && point.current) {
        const button = targetAt(point.current.x, point.current.y);
        if (button?.hasAttribute("data-pin")) onMove?.(chat, { pin: true });
        if (button?.hasAttribute("data-create")) onMove?.(chat, { create: true });
        if (button?.dataset.project !== undefined) onMove?.(chat, { projectId: button.dataset.project || null });
      }
      cancel();
      return moving;
    },
  };
}

export function ChatDestinations({ move, controller, places }: {
  move: ReturnType<typeof useChatDestinations>;
  controller: SidebarSyncController;
  places: ReadonlyMap<string, GitPlace>;
}) {
  const { chat } = move;
  if (!chat) return null;
  const pinned = controller.isPinned(chat.id);
  const projects = applyStoredOrdering(controller.catalog.projects, controller.sidebarState.projectOrder, p => p.id);
  return (
    <div className="sb-move" ref={move.panel} role="group" aria-label="Move chat"
      onKeyDown={e => { if (e.key === "Escape") move.cancel(); }}>
      <div className="sb-section-label">{pinned ? `Move & unpin “${chat.name}” to` : `Move “${chat.name}” to`}</div>
      <button type="button" data-create onClick={() => move.choose({ create: true })}>＋　New project</button>
      {projects.map(p => {
        const git = places.get(p.id)?.git;
        const label = git ? `${git.repository} / ${branchLabel({ git }, p.name)}` : p.name;
        const same = chat.projectId === p.id;
        return (
          <button type="button" key={p.id} data-project={p.id} disabled={!pinned && same}
            title={p.path} onClick={() => move.choose({ projectId: p.id })}>
            <FolderIcon size={14} /> {label}{same ? (pinned ? " · Unpin here" : " · Current") : ""}
          </button>
        );
      })}
      <button type="button" data-project="" disabled={!pinned && chat.projectId === null} onClick={() => move.choose({ projectId: null })}>
        Recents{chat.projectId === null ? (pinned ? " · Unpin here" : " · Current") : ""}
      </button>
      <button type="button" onClick={move.cancel}>Cancel</button>
    </div>
  );
}
