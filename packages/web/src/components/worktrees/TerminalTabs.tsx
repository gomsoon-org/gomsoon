import type { TerminalSessionSummary } from "@gomsoon/protocol";

type Terminal = Pick<TerminalSessionSummary, "workspaceId" | "id" | "purpose" | "status">;

interface TerminalTabsProps {
  terminals: Terminal[];
  active: Terminal | null;
  onSelect: (id: string) => void;
  onAdd?: () => void;
  onClose?: (id: string) => void;
  creating?: boolean;
}

export function TerminalTabs({ terminals, active, onSelect, onAdd, onClose, creating }: TerminalTabsProps) {
  if (!active) return null;
  const here = terminals.filter(item => item.workspaceId === active.workspaceId);
  if (here.length < 2 && !onAdd) return null;
  const shells = here.filter(item => !item.purpose);
  return (
    <div className="ws-term-tabs" role="group" aria-label="Terminal view">
      {here.map(item => {
        const label = item.purpose ? "Setup" : shells.length === 1 ? "Shell" : `Shell ${shells.indexOf(item) + 1}`;
        const selected = active.id === item.id;
        return (
          <span key={item.id}>
            <button
              type="button"
              className={selected ? "ws-btn active" : "ws-btn"}
              ref={selected ? node => { node?.scrollIntoView({ block: "nearest", inline: "nearest" }); } : undefined}
              aria-pressed={selected}
              onClick={() => onSelect(item.id)}
            >{label}</button>
            {!item.purpose && onClose && (
              <button type="button" className="ws-key-btn" aria-label={`Close ${label}`}
                title={`Stop and close ${label}`} onClick={() => onClose(item.id)}>×</button>
            )}
          </span>
        );
      })}
      {onAdd && <button type="button" className="ws-btn" aria-label="New terminal"
        disabled={creating} onClick={onAdd}>+</button>}
    </div>
  );
}
