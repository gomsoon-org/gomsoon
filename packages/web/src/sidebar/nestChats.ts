import { arrayMove } from "@dnd-kit/sortable";
import type { WorkspaceSummary } from "@gomsoon/protocol";

export interface NestedRow {
  ws: WorkspaceSummary;
  depth: number;
  /** IDs of the rows with the same parent, this one included, in list order. */
  siblings: readonly string[];
}

/**
 * Puts each chat under the chat that started it. The list's own order decides between siblings; a
 * chat whose parent is not in this list stays at the top level.
 */
export function nestByParent(rows: readonly WorkspaceSummary[]): NestedRow[] {
  const ids = new Set(rows.map((row) => row.id));
  const children = new Map<string, WorkspaceSummary[]>();
  const roots: WorkspaceSummary[] = [];
  for (const row of rows) {
    const parent = row.parentId;
    if (parent === undefined || parent === row.id || !ids.has(parent)) roots.push(row);
    else children.set(parent, [...(children.get(parent) ?? []), row]);
  }

  const out: NestedRow[] = [];
  const seen = new Set<string>();
  const add = (group: readonly WorkspaceSummary[], depth: number) => {
    const siblings = group.map((row) => row.id);
    for (const ws of group) {
      if (seen.has(ws.id)) continue;
      seen.add(ws.id);
      out.push({ ws, depth, siblings });
      add(children.get(ws.id) ?? [], depth + 1);
    }
  };
  add(roots, 0);
  // Parents that form a loop have no root. Such chats must still be listed.
  for (const row of rows) if (!seen.has(row.id)) add([row], 0);
  return out;
}

/** The chat and all chats below it, parents first. */
export function withDescendants(rows: readonly { id: string; parentId?: string }[], id: string): string[] {
  const found = new Set([id]);
  for (const parent of found) for (const row of rows) if (row.parentId === parent) found.add(row.id);
  return [...found];
}

/** The new list order after moving a chat past a sibling, or null when there is none that way. */
export function moveAmongSiblings(
  nested: readonly NestedRow[],
  id: string,
  delta: -1 | 1,
): string[] | null {
  const order = nested.map((row) => row.ws.id);
  const siblings = nested.find((row) => row.ws.id === id)?.siblings ?? [];
  const target = siblings[siblings.indexOf(id) + delta];
  if (target === undefined) return null;
  return arrayMove(order, order.indexOf(id), order.indexOf(target));
}
