import { ForkIcon } from "../sidebar/SidebarIcons";

/** Where the messages a forked chat took over end. */
export function ForkDivider({ title, onOpen }: { title: string; onOpen?: () => void }) {
  const label = (<>
    <ForkIcon size={14} />
    <span>Forked from {title}</span>
  </>);
  return (
    <div className="ws-fork-rule">
      {onOpen ? (
        <button type="button" title="Open the original chat" onClick={onOpen}>
          {label}
          <span aria-hidden="true">↗</span>
        </button>
      ) : <span>{label}</span>}
    </div>
  );
}
