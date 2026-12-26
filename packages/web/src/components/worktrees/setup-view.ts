import type { TerminalSessionSummary } from "@gomsoon/protocol";

type Box = Pick<HTMLElement, "scrollWidth" | "clientWidth" | "scrollHeight" | "clientHeight">;

export function setupClipped(box: Box): boolean {
  return box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1;
}

type Terminal = Pick<TerminalSessionSummary, "workspaceId" | "id" | "purpose" | "status">;

export function workspaceTerminal<T extends Terminal>(all: T[], workspaceId: string, selected: string | null): T | null {
  const here = all.filter((terminal) => terminal.workspaceId === workspaceId);
  return here.find((terminal) => terminal.id === selected)
    ?? here.find((terminal) => terminal.purpose === "setup")
    ?? here.find((terminal) => terminal.status === "running")
    ?? here[0]
    ?? null;
}
