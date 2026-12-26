import type { TerminalSessionSummary } from "@gomsoon/protocol";

type Terminal = Pick<TerminalSessionSummary, "workspaceId" | "id" | "purpose" | "status">;

interface TerminalTabsProps {
  terminals: Terminal[];
  active: Terminal | null;
  shellId?: string;
  onSelect: (id: string) => void;
}

export function TerminalTabs({ terminals, active, shellId, onSelect }: TerminalTabsProps) {
  if (!active) return null;
  const here = terminals.filter((item) => item.workspaceId === active.workspaceId);
  const setup = here.find((item) => item.purpose === "setup");
  const shells = here.filter((item) => !item.purpose);
  const shell = shells.find((item) => item.id === shellId)
    ?? shells.find((item) => item.status === "running")
    ?? shells[0];
  if (!setup || !shell) return null;

  const showingSetup = active.purpose === "setup";
  return (
    <div className="ws-term-tabs" role="group" aria-label="Terminal view">
      <button
        type="button"
        className={showingSetup ? "ws-btn active" : "ws-btn"}
        aria-pressed={showingSetup}
        onClick={() => onSelect(setup.id)}
      >Setup</button>
      <button
        type="button"
        className={showingSetup ? "ws-btn" : "ws-btn active"}
        aria-pressed={!showingSetup}
        onClick={() => onSelect(shell.id)}
      >Shell</button>
    </div>
  );
}
