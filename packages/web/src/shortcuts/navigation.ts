import type { SettingsJumpTarget } from "../settings/SettingsScreen";
import type { ScreenRef } from "../plugins/app/surfaces";

export type Visit =
  | { view: "workspace"; id: string }
  | { view: "settings"; target: SettingsJumpTarget | null }
  | { view: "schedules" }
  | { view: "activity" }
  | { view: "plugin"; screen: ScreenRef };

/** One history per connected host. Replaying a page must leave the forward branch intact. */
export function createVisits() {
  const pages: Visit[] = [];
  let index = -1;
  return {
    visit(page: Visit) {
      if (JSON.stringify(pages[index]) === JSON.stringify(page)) return;
      pages.splice(++index, pages.length, page);
    },
    move(direction: -1 | 1, deleted?: ReadonlySet<string>): Visit | undefined {
      for (let i = index + direction; i >= 0 && i < pages.length; i += direction) {
        const page = pages[i]!;
        if (page.view === "workspace" && deleted?.has(page.id)) continue;
        index = i;
        return page;
      }
      return undefined;
    },
  };
}

/** The rendered rows already reflect nesting, folding, pinning, and the user's sort order. */
export function stepChat(current: string | null, direction: -1 | 1, lastRow?: HTMLButtonElement | null) {
  const rows = Array.from(document.querySelectorAll<HTMLButtonElement>(".sb-aside button[data-sidebar-chat]"));
  if (!rows.length) return;
  // A pinned chat can also occur in its original group.
  const last = lastRow?.dataset.sidebarChat === current ? rows.indexOf(lastRow) : -1;
  const index = last >= 0 ? last : rows.findIndex(row => row.dataset.sidebarChat === current);
  const start = index < 0 && direction < 0 ? 0 : index;
  const next = rows[(start + direction + rows.length) % rows.length]!;
  next.click();
  next.scrollIntoView({ block: "nearest" });
  return next;
}
