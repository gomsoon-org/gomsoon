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
  /** Shared repository id, falling back to `worktree.commonDir` when `git` is missing. */
  repositoryId?: string;
  /** Repository name fallback derived from `worktree.commonDir` when `git` is missing. */
  repositoryName?: string;
  /** Canonical scope key for per-workspace account orders. */
  orderScopeId?: string;
}

function repositoryNameFromCommonDir(commonDir: string): string {
  const parts = commonDir.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
  const last = parts.at(-1) ?? commonDir;
  if (last === ".git") return parts.at(-2) ?? last;
  return last.replace(/\.git$/, "");
}

function placeRepositoryId(place: GitPlace | undefined): string | undefined {
  return place?.git?.repositoryId ?? place?.repositoryId;
}

function checkoutRank(place: GitPlace | undefined): number {
  if (!place?.git) return 2;
  return place.git.linked ? 1 : 0;
}

export function gitPlaces(
  workspaces: readonly Pick<WorkspaceRecord, "id" | "git" | "worktree">[],
): Map<string, GitPlace> {
  const places = new Map<string, GitPlace>();
  for (const { id, git, worktree } of workspaces) {
    if (git || worktree) {
      const repositoryId = git?.repositoryId ?? worktree?.commonDir;
      const repositoryName = git?.repository ?? (worktree ? repositoryNameFromCommonDir(worktree.commonDir) : undefined);
      places.set(id, {
        git,
        managed: worktree !== undefined,
        repositoryId,
        repositoryName,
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
  const repositories = new Map<string, Extract<SidebarBlock<G>, { kind: "repository" }>>();
  for (const group of groups) {
    const place = places.get(group.project.id);
    const repositoryId = placeRepositoryId(place);
    if (!repositoryId) {
      blocks.push({ kind: "project", id: group.project.id, group });
      continue;
    }
    const existing = repositories.get(repositoryId);
    if (existing) {
      existing.groups.push(group);
      if (place?.git?.repository) existing.name = place.git.repository;
      continue;
    }
    const block: Extract<SidebarBlock<G>, { kind: "repository" }> = {
      kind: "repository",
      id: `repo:${repositoryId}`,
      name: place?.git?.repository ?? place?.repositoryName ?? repositoryNameFromCommonDir(repositoryId),
      groups: [group],
    };
    repositories.set(repositoryId, block);
    blocks.push(block);
  }
  for (const block of repositories.values()) {
    block.groups.sort((a, b) => checkoutRank(places.get(a.project.id)) - checkoutRank(places.get(b.project.id)));
  }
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
  const repositoryId = placeRepositoryId(places.get(home));
  if (!repositoryId) return [home];
  return projects.filter(p => placeRepositoryId(places.get(p.id)) === repositoryId).map(p => p.id);
}
