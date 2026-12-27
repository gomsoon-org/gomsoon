/**
 * The sidebar keeps one project per workspace folder. Folders of the same git repository are
 * drawn together: one repository heading above all its chats.
 */
import { accountOrderScopeId, type WorkspaceGit, type WorkspaceRecord } from "@gomsoon/protocol";

export interface GitPlace {
  /** Missing when the folder is gone or git no longer reads it. */
  git?: WorkspaceGit;
  /** Gomsoon made this worktree, so archiving it deletes the folder. */
  managed: boolean;
  /** Canonical scope key for per-workspace account orders. */
  orderScopeId?: string;
}

export function gitPlaces(
  workspaces: readonly Pick<WorkspaceRecord, "id" | "git" | "worktree">[],
): Map<string, GitPlace> {
  const places = new Map<string, GitPlace>();
  for (const { id, git, worktree } of workspaces) {
    if (git || worktree) {
      places.set(id, {
        git,
        managed: worktree !== undefined,
        orderScopeId: accountOrderScopeId({ id, git, worktree }),
      });
    }
  }
  return places;
}

export type SidebarBlock<G> =
  | { kind: "project"; id: string; group: G }
  | { kind: "repository"; id: string; name: string; groups: G[] };

export function repositoryBlocks<G extends { project: { id: string } }>(
  groups: readonly G[],
  places: ReadonlyMap<string, GitPlace>,
): SidebarBlock<G>[] {
  const blocks: SidebarBlock<G>[] = [];
  const repositories = new Map<string, G[]>();
  for (const group of groups) {
    const git = places.get(group.project.id)?.git;
    if (!git) {
      blocks.push({ kind: "project", id: group.project.id, group });
      continue;
    }
    const members = repositories.get(git.repositoryId);
    if (members) {
      members.push(group);
      continue;
    }
    const first = [group];
    repositories.set(git.repositoryId, first);
    blocks.push({
      kind: "repository",
      id: `repo:${git.repositoryId}`,
      name: git.repository,
      groups: first,
    });
  }
  const linked = (group: G) => Number(places.get(group.project.id)!.git!.linked);
  for (const members of repositories.values()) members.sort((a, b) => linked(a) - linked(b));
  return blocks;
}

/** The order of projects after blocks were moved into `blockIds`. */
export function projectOrder<G extends { project: { id: string } }>(
  blocks: readonly SidebarBlock<G>[],
  blockIds: readonly string[],
): string[] {
  const byId = new Map(blocks.map((block) => [block.id, block]));
  return blockIds.flatMap((id) => {
    const block = byId.get(id);
    if (!block) return [];
    return block.kind === "project" ? [block.group.project.id] : block.groups.map((g) => g.project.id);
  });
}

/** `folderName` tells a folder inside a checkout apart from the checkout itself. */
export function branchLabel({ git }: { git: WorkspaceGit }, folderName: string): string {
  const branch = git.branch ?? "No branch";
  return git.root ? branch : `${branch} · ${folderName}`;
}

/** Include empty checkouts even if the current display settings hide them. */
export function projectWorkspaceIds(
  home: string,
  projects: readonly { id: string }[],
  places: ReadonlyMap<string, GitPlace>,
): string[] {
  const repositoryId = places.get(home)?.git?.repositoryId;
  if (!repositoryId) return [home];
  return projects.filter(p => places.get(p.id)?.git?.repositoryId === repositoryId).map(p => p.id);
}
