import { getEventCoordinates } from "@dnd-kit/utilities";
import { applyStoredOrdering, type WorkspaceSummary } from "@gomsoon/protocol";
import { useEffect, useRef, useState } from "react";
import { branchLabel, type GitPlace } from "./repoBlocks";
import { createPortal } from "react-dom";
import { FolderIcon, GripIcon } from "./SidebarIcons";
import type { SidebarSyncController } from "./useDaemonSidebarSync";
import { useBackHandler } from "../lib/back-stack";

export type Destination = { projectId: string | null } | { create: true } | { pin: true };
export type MoveChat = (chat: WorkspaceSummary, target: Destination) => void;

export function useChatDestinations(onMove: MoveChat | undefined, isPinned: (id: string) => boolean) {
  const [chat, setChat] = useState<WorkspaceSummary | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState(false);
  const sensor = useRef<{ controller: AbortController; source: WorkspaceSummary } | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const hint = useRef<HTMLSpanElement>(null);
  const hovered = useRef<HTMLElement | null>(null);
  const point = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => () => sensor.current?.controller.abort(), []);

  function cancel() {
    sensor.current?.controller.abort();
    sensor.current = null;
    point.current = null;
    hovered.current?.removeAttribute("data-over");
    hovered.current = null;
    setDragging(false);
    setChat(null);
  }
  useBackHandler(!!chat, cancel);

  function targetAt(ws: WorkspaceSummary, x: number, y: number) {
    const target = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-chat-project], [data-chat-pin]");
    if (!target || !sidebar.current?.contains(target)) return null;
    if (target.hasAttribute("data-chat-pin")) return isPinned(ws.id) ? null : target;
    const projectId = target.dataset.chatProject || null;
    return projectId === ws.projectId && !isPinned(ws.id) ? null : target;
  }

  useEffect(() => {
    if (!chat) return;
    if (!dragging) {
      panel.current?.querySelector("button")?.focus();
      return;
    }
    const source = chat;
    // Keep hit testing during edge scrolling even when the pointer is still.
    let frame: number;
    function track() {
      const node = scroll.current;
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
      const next = targetAt(source, x, y);
      if (hovered.current !== next) {
        hovered.current?.removeAttribute("data-over");
        next?.setAttribute("data-over", "true");
        hovered.current = next;
        if (hint.current) {
          const action = isPinned(source.id) ? "Unpin & move to" : "Move to";
          hint.current.textContent = !next ? "Drag to a project"
            : next.hasAttribute("data-chat-pin") ? "Pin chat"
            : source.projectId === (next.dataset.chatProject || null) ? "Unpin chat"
            : `↳ ${action} ${next.getAttribute("aria-label") ?? "Recents"}`;
        }
      }
      // Keep the overlay outside the scrolling sidebar and out of hit testing.
      const preview = card.current;
      if (preview) {
        const left = Math.max(6, Math.min(x + 14, window.innerWidth - preview.offsetWidth - 6));
        const top = y + 16 + preview.offsetHeight > window.innerHeight - 6
          ? Math.max(6, y - preview.offsetHeight - 10) : y + 16;
        preview.style.transform = `translate3d(${left}px, ${top}px, 0)`;
        preview.style.visibility = "visible";
      }
      frame = requestAnimationFrame(track);
    }
    track();
    return () => cancelAnimationFrame(frame);
  }, [chat, dragging, isPinned]);

  return {
    chat, panel, sidebar, scroll, dragging, cancel, open: setChat,
    preview: dragging && chat ? createPortal(
      <div ref={card} className="sb-drag-card" aria-hidden="true">
        <GripIcon size={14} />
        <strong>{chat.name}</strong>
        <span ref={hint}>Drag to a project</span>
      </div>,
      document.body,
    ) : null,
    choose(target: Destination) {
      if (chat) onMove?.(chat, target);
      cancel();
    },
    start(ws: WorkspaceSummary, event: Event, list: HTMLElement, manual: boolean) {
      if (!onMove || ws.archived || !getEventCoordinates(event)) return;
      sensor.current?.controller.abort();
      const controller = new AbortController();
      sensor.current = { controller, source: ws };
      const { signal } = controller;
      // Use viewport coordinates even when sortable transforms are vertical or
      // the source list has scrolled. Keyboard sorting stays with dnd-kit.
      function trackPointer(e: Event) {
        const pos = getEventCoordinates(e);
        if (!pos) return;
        if (!point.current) {
          const rect = list.getBoundingClientRect();
          if (manual && pos.y >= rect.top && pos.y <= rect.bottom) return;
          if (manual) {
            setDragging(true);
            setChat(ws);
          }
        }
        point.current = pos;
      }
      // dnd-kit activates at document level. Listen on the way up so even
      // the mousemove that crossed the threshold can highlight a target.
      window.addEventListener("mousemove", trackPointer, { signal });
      window.addEventListener("touchmove", trackPointer, { capture: true, signal });
      // The activating mousemove can also be the last one. Capture release
      // before dnd-kit ends the drag, even if React has yet to render it.
      window.addEventListener("mouseup", trackPointer, { capture: true, signal });
      // A long press alone must never drop a chat on a newly exposed row.
      if (!manual) {
        setDragging(true);
        setChat(ws);
      }
    },
    end(cancelled: boolean) {
      if (!sensor.current) return false;
      const moving = !!point.current;
      const { source } = sensor.current;
      if (!cancelled && point.current) {
        const target = targetAt(source, point.current.x, point.current.y);
        if (target) {
          onMove?.(source, target.hasAttribute("data-chat-pin")
            ? { pin: true }
            : { projectId: target.dataset.chatProject || null });
        }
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
