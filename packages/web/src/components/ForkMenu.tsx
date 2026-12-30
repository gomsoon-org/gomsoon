import { useEffect, useRef, useState } from "react";
import { useBackHandler } from "../lib/back-stack";
import { ForkIcon, MoreIcon } from "../sidebar/SidebarIcons";

/** The ellipsis menu of one message. */
export function ForkMenu({ onFork }: { onFork: () => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const item = useRef<HTMLButtonElement>(null);
  useBackHandler(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    // Also scrolls the menu of the last message into view.
    item.current?.focus();
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  return (
    <div
      ref={root}
      className="ws-fork-menu"
      onKeyDown={(event) => {
        if (!open || (event.key !== "Escape" && event.key !== "Tab")) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
        }
        trigger.current?.focus();
        setOpen(false);
      }}
    >
      <button ref={trigger} type="button" className="ws-fork-more" aria-label="More message actions"
        title="More message actions" aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen(!open)}>
        <MoreIcon size={16} />
      </button>
      {open && (
        <div role="menu" aria-label="Message actions" className="ws-fork-list">
          <button ref={item} type="button" role="menuitem" className="ws-fork-item"
            onClick={() => {
              setOpen(false);
              onFork();
            }}>
            <ForkIcon size={16} />
            <span>Fork from here</span>
          </button>
        </div>
      )}
    </div>
  );
}
