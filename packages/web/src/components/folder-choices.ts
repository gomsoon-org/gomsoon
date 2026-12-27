import type { WorkspaceRecord } from "@gomsoon/protocol";

export type Folder = Pick<WorkspaceRecord, "id" | "name" | "cwd" | "updatedAt" | "git" | "worktree" | "archivedAt">;
export type FolderChat = { projectId?: string | null; updatedAt: string };

type Desktop = { pickFolder?: () => Promise<string | null> };

export function localFolderPicker(hostKey: string | null, desktop = (globalThis as { gomsoonDesktop?: Desktop }).gomsoonDesktop) {
  return hostKey === null ? desktop?.pickFolder : undefined;
}

export const folderPath = (value: string) => value.trim().startsWith("/");

export function recentFolders(workspaces: readonly Folder[], chats: readonly FolderChat[], query: string) {
  const used = new Map(workspaces.map(w => [w.id, w.updatedAt]));
  for (const { projectId, updatedAt } of chats) {
    if (projectId && updatedAt > (used.get(projectId) ?? "")) used.set(projectId, updatedAt);
  }
  // First-send worktrees have their own workspace ID. Show their activity on the main checkout.
  const latestByRepo = new Map<string, string>();
  for (const w of workspaces) {
    if (w.archivedAt || !w.git?.root) continue;
    const when = used.get(w.id)!;
    const repo = w.git.repositoryId;
    if (when > (latestByRepo.get(repo) ?? "")) latestByRepo.set(repo, when);
  }
  const lastUse = (w: Folder) => w.git?.root ? latestByRepo.get(w.git.repositoryId)! : used.get(w.id)!;
  const needle = query.trim().toLowerCase();
  return workspaces
    .filter(w => !w.archivedAt && !w.worktree && !w.git?.linked &&
      (w.name.toLowerCase().includes(needle) || w.cwd.toLowerCase().includes(needle)))
    .sort((a, b) => lastUse(b).localeCompare(lastUse(a)))
    .slice(0, 10);
}
