import { MacTabs } from "../MacComputers";
import { TeamIcon, TeamRows } from "./TeamRows";
import type { TeamNavigation, TeamProject } from "../team/sidebar";
import { UsageStrip } from "../usage/Usage";
import { arrayMove } from "@dnd-kit/sortable";
import {
  ChatTitleSchema,
  RECENTS_ORDER_KEY,
  sortWorkspaceSummaries,
  type SidebarWorkspaceSort,
  type WorkspaceSummary,
} from "@gomsoon/protocol";
import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import {
  ArchiveIcon,
  CheckIcon,
  ChevronIcon,
  ClockIcon,
  CloseIcon,
  FolderIcon,
  ForkIcon,
  MoreIcon,
  PinIcon,
  RefreshIcon,
  SettingsIcon,
  SlidersIcon,
} from "./SidebarIcons";
import { useBackHandler } from "../lib/back-stack";
import { ChatDestinations, useChatDestinations, type MoveChat } from "./ChatDestinations";
import { SortableDragHandle, SortableList, SortableRowButton } from "./SortableList";
import { PluginSidebarBadges } from "../plugins/app/surfaces";
import { moveAmongSiblings, nestByParent, type NestedRow } from "./nestChats";
import {
  projectWorkspaceIds,
  branchLabel,
  projectOrder,
  repositoryBlocks,
  type GitPlace,
} from "./repoBlocks";
import type { SidebarSyncController } from "./useDaemonSidebarSync";
import { UpdateCard } from "../components/UpdateCard";

const SESSION_LABELS = {
  active: "Running",
  waiting: "Quota wait",
  needs_input: "Needs you",
  done: "Done",
  failed: "Failed",
  idle: "Idle",
} satisfies Record<WorkspaceSummary["status"], string>;

const NO_PLACES: ReadonlyMap<string, GitPlace> = new Map();

const SORT_OPTIONS: ReadonlyArray<{ value: SidebarWorkspaceSort; label: string }> = [
  { value: "updated", label: "Last updated" },
  { value: "created", label: "Created" },
  { value: "manual", label: "Manual order" },
];

const VIEW_TOGGLES: ReadonlyArray<{
  key: "showArchived" | "showEmptyProjects" | "compactMode";
  label: string;
}> = [
  { key: "showArchived", label: "Show archived" },
  { key: "showEmptyProjects", label: "Show empty projects" },
  { key: "compactMode", label: "Compact density" },
];

function positionMenu(menu: HTMLDivElement | null) {
  // Keep menus outside scrollable lists and within the viewport.
  const trigger = menu?.previousElementSibling;
  if (!menu || !trigger || !menu.showPopover) return;
  if (!menu.matches(":popover-open")) menu.showPopover();
  const rect = trigger.getBoundingClientRect();
  menu.style.left = `${Math.max(4, rect.right - menu.offsetWidth)}px`;
  menu.style.top = `${Math.max(4, Math.min(rect.bottom, innerHeight - menu.offsetHeight - 4))}px`;
}

export const Sidebar = memo(function Sidebar({
  controller, phoneConnection, onRetryPhone, revealProject, onProjectRevealed,
  archivePanel,
  onToggleArchive,
  onSelectWorkspace,
  onOpenSettings,
  onOpenImport,
  onAddWorkspace,
  onMoveChat,
  onNewChat,
  onRenameChat,
  onArchiveChat,
  onDeleteChat,
  onNewChatInProject,
  places = NO_PLACES,
  forkedChats,
  onNewWorktreeChat,
  onNewWorktree,
  shareActions,
  teamNavigation,
  onRemoveProject,
  onRestoreWorkspace,
  onOpenWorkspaceAccountOrder,
  customOrderScopes,
  autoReviewWorkspaces,
  onToggleWorkspaceAutoReview,
  onToggleWorkspaceSandbox,
  sandboxWorkspaceIds,
  onOpenActivity, activityActive,
  onOpenSchedules,
  searchButton,
  schedulesActive,
  pluginScreenActive,
  draftActive,
  pluginDestinations,
  mobileOpen,
  onCloseMobile,
}: {
  controller: SidebarSyncController;
  phoneConnection?: "connected" | "offline" | "connecting" | "quiet";
  onRetryPhone?: () => void;
  revealProject?: string | null;
  onProjectRevealed?: () => void;
  archivePanel?: ReactNode;
  onToggleArchive?: () => void;
  onSelectWorkspace?: (workspaceId: string, row: HTMLButtonElement) => void;
  onOpenSettings?: () => void;
  onOpenImport?: () => void;
  onMoveChat?: MoveChat;
  onAddWorkspace?: () => void;
  onNewChat?: () => void;
  onDeleteChat?: (id: string, title: string) => void;
  onRenameChat?: RenameChat;
  onArchiveChat?: (id: string) => void;
  onNewChatInProject?: (projectId: string) => void;
  /** Where each project's folder stands in git, by project id. */
  places?: ReadonlyMap<string, GitPlace>;
  /** Ids of the chats that were forked from another. */
  forkedChats?: ReadonlySet<string>;
  onNewWorktreeChat?: (projectId: string) => void;
  onNewWorktree?: (projectId: string) => void;
  teamNavigation?: TeamNavigation;
  shareActions?: ReadonlyMap<string, () => void>;
  onRemoveProject?: (name: string, workspaceIds: string[]) => void;
  onRestoreWorkspace?: (workspaceId: string) => void;
  onOpenWorkspaceAccountOrder?: (workspaceKey: string, workspaceName: string) => void;
  /** Scope keys that currently have a custom per-workspace account order. */
  customOrderScopes?: ReadonlySet<string>;
  /** Workspace paths (cwd) currently opted into host permission auto-review. */
  autoReviewWorkspaces?: ReadonlySet<string>;
  onToggleWorkspaceAutoReview?: (cwd: string) => void;
  /** Toggles opt-in OS write sandbox default for a workspace. */
  onToggleWorkspaceSandbox?: (workspaceId: string, next: "off" | "workspace-write") => void;
  /** Workspace IDs currently defaulting to Workspace-Write OS sandboxing. */
  sandboxWorkspaceIds?: ReadonlySet<string>;
  searchButton?: React.ReactNode;
  activityActive?: boolean;
  onOpenActivity?: () => void;
  onOpenSchedules?: () => void;
  schedulesActive?: boolean;
  /** A plugin's screen has the main area, so no chat is the current one. */
  pluginScreenActive?: boolean;
  /** An unsent local draft has the main area, so no sidebar chat is highlighted. */
  draftActive?: boolean;
  /** Rows for the screens plugins add, below Schedules. */
  pluginDestinations?: ReactNode;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}) {
  const moveChat = useChatDestinations(onMoveChat, controller.isPinned);
  const menuChat = moveChat.dragging ? null : moveChat.chat;
  useEffect(() => {
    const chat = moveChat.chat;
    if (chat && !controller.catalog.workspaces.some(ws =>
      ws.id === chat.id && !ws.archived && ws.projectId === chat.projectId
    )) moveChat.cancel();
  }, [controller.catalog.workspaces, moveChat.chat]);
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
  const [editing, setEditing] = useState<{ key: string; row: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    // A project can collapse or a chat can leave the list during an edit.
    if (editing && !editing.row.querySelector(".sb-rename")?.isConnected) setEditing(null);
  });
  const [openRowMenu, setOpenRowMenu] = useState<string | null>(null);
  useBackHandler(displayMenuOpen || openRowMenu !== null, () => {
    setDisplayMenuOpen(false);
    setOpenRowMenu(null);
  });
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set());
  const revealTarget = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!revealProject) return;
    if (collapsedProjects.has(revealProject)) {
      const expanded = new Set(collapsedProjects);
      expanded.delete(revealProject);
      setCollapsedProjects(expanded);
      return;
    }
    const button = revealTarget.current;
    if (button) {
      button.focus({preventScroll: true});
      button.scrollIntoView({block: "center", behavior: "instant"});
      const color = "color-mix(in srgb, var(--gm-success) 22%, transparent)";
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      button.parentElement?.animate(
        {backgroundColor: [color, color, reduced ? color : "transparent"]},
        {duration: 1100},
      );
    }
    onProjectRevealed?.();
  }, [revealProject, collapsedProjects, onProjectRevealed]);
  const headerRef = useRef<HTMLDivElement>(null);

  const { sidebarState, projected, isSaving, errorMessage } = controller;
  const connectionStatus = phoneConnection ?? controller.connectionStatus;
  const compact = sidebarState.visibility.compactMode;
  const isManualSort = sidebarState.workspaceSort === "manual";
  const hasNonDefaultView =
    sidebarState.visibility.showArchived ||
    !sidebarState.visibility.showEmptyProjects ||
    sidebarState.visibility.compactMode ||
    sidebarState.workspaceSort !== "updated";

  const displayMenuOpenRef = useRef(displayMenuOpen);
  displayMenuOpenRef.current = displayMenuOpen;
  const openRowMenuRef = useRef(openRowMenu);
  openRowMenuRef.current = openRowMenu;

  useEffect(() => {
    const onDocClick = (event: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(event.target as Node)) {
        setDisplayMenuOpen(false);
      }
      setOpenRowMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (displayMenuOpenRef.current || openRowMenuRef.current) {
        event.stopPropagation();
        setDisplayMenuOpen(false);
        setOpenRowMenu(null);
        return;
      }
      onCloseMobile?.();
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onCloseMobile]);

  const showActions = (key: string) => (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDisplayMenuOpen(false);
    setOpenRowMenu(key);
  };

  const toggleProjectCollapsed = (projectId: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const projectLabel = (projectId: string | null) => {
    if (projectId === null) return "Recents";
    const project = controller.catalog.projects.find((p) => p.id === projectId);
    const git = places.get(projectId)?.git;
    if (git) return `${git.repository} / ${branchLabel({ git }, project?.name ?? projectId)}`;
    return project?.name ?? "Project";
  };

  const renderWorkspaceRow = (
    nested: readonly NestedRow[],
    { ws, depth }: NestedRow,
    scope: "pinned" | string,
    canReorder: boolean,
  ) => {
    const movable = onMoveChat && !ws.archived;
    const selected = !teamNavigation?.selected && !activityActive && !schedulesActive && !pluginScreenActive && !draftActive && controller.selectedWorkspaceId === ws.id;
    const pinned = controller.isPinned(ws.id);
    const showMeta = scope === "pinned";
    const menuKey = `${scope}:${ws.id}`;
    const isMenuOpen = openRowMenu === menuKey;

    const earlier = moveAmongSiblings(nested, ws.id, -1);
    const later = moveAmongSiblings(nested, ws.id, 1);
    const move = (nextIds: string[] | null) => {
      if (!nextIds) return;
      if (scope === "pinned") controller.reorderPinned(nextIds);
      else controller.reorderProjectWorkspaces(scope, nextIds);
      setOpenRowMenu(null);
    };

    const rowClasses = [
      "sb-row",
      compact ? "sb-row-compact" : "",
      selected ? "sb-row-selected" : "",
      ws.archived ? "sb-row-archived" : "",
      showMeta ? "sb-row-with-meta" : "",
      depth > 0 ? "sb-row-child" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const indent = depth > 0 ? ({ "--sb-depth": Math.min(depth, 3) } as CSSProperties) : undefined;
    if (editing?.key === menuKey && onRenameChat && !ws.archived) {
      return (
        <div className={rowClasses} style={indent}>
          <RenameEditor key={menuKey} chat={ws} save={onRenameChat}
            close={() => {
              setEditing(current => current === editing ? null : current);
              requestAnimationFrame(() => {
                if (document.activeElement === document.body) {
                  editing.row.querySelector<HTMLButtonElement>("[data-sidebar-chat]")?.focus();
                }
              });
            }} />
        </div>
      );
    }

    return (
      <div
        className={rowClasses}
        onContextMenu={showActions(menuKey)}
        data-menu-open={isMenuOpen ? "true" : undefined}
        // Deeper levels share one indent so that titles stay readable.
        style={indent}
      >
        {(canReorder || movable) && (
          <SortableDragHandle
            ariaLabel={`${movable ? "Move" : "Reorder"} ${ws.name}`}
            onKeyboardMove={movable && !canReorder ? () => moveChat.open(ws) : undefined}
            title={movable ? (canReorder ? "Drag outside the list to move, or within it to reorder" : "Drag to move chat") : undefined}
          />
        )}

        <SortableRowButton
          draggableRow={!!movable || canReorder}
          type="button"
          className="sb-row-main"
          data-sidebar-chat={ws.id}
          title={ws.projectId && places.get(ws.projectId)?.git ? projectLabel(ws.projectId) : undefined}
          aria-current={selected ? "page" : undefined}
          onClick={(event) => {
            controller.selectWorkspace(ws.id);
            onSelectWorkspace?.(ws.id, event.currentTarget);
            onCloseMobile?.();
          }}
        >
          {forkedChats?.has(ws.id) && <ForkIcon size={13} style={{ color: "var(--ink-muted)" }} />}
          <span className="sb-row-text">
            <span className="sb-row-title">{ws.name}</span>
            {showMeta && <span className="sb-row-meta">{projectLabel(ws.projectId)}</span>}
          </span>
          {forkedChats?.has(ws.id) && <span className="sr-only">, forked chat</span>}
          {depth > 0 && <span className="sr-only">, started by another chat</span>}
          {!showMeta && pinned && (
            <PinIcon size={11} filled style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
          )}
          {ws.archived && (
            <ArchiveIcon size={11} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
          )}
          <span className={`sb-session-status is-${ws.status}`}>
            <span aria-hidden="true">
              {ws.status === "needs_input" ? "?" : ws.status === "failed" ? <b>!</b> : null}
            </span>
            {SESSION_LABELS[ws.status]}
          </span>
        </SortableRowButton>

        <div className="sb-trailing">
          {!ws.archived && !mobileOpen && onArchiveChat && (
            <button type="button" className="sb-more-btn sb-archive-btn" title="Archive"
              aria-label={`Archive ${ws.name}`}
              onClick={(e) => {
                e.stopPropagation();
                setOpenRowMenu(null);
                onArchiveChat(ws.id);
              }}>
              <svg aria-hidden="true" width="17" height="17" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2 5h4l1 1h7v6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM4 5V2.5h8V6M6.5 9h3" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className="sb-more-btn"
            aria-label={`More actions for ${ws.name}`}
            aria-haspopup="menu"
            aria-expanded={isMenuOpen}
            onClick={(e) => {
              e.stopPropagation();
              setDisplayMenuOpen(false);
              setOpenRowMenu(isMenuOpen ? null : menuKey);
            }}
          >
            <MoreIcon size={13} />
          </button>

          {isMenuOpen && (
            <div
              role="menu"
              aria-label={`Actions for ${ws.name}`}
              popover="manual"
              ref={positionMenu}
              className="sb-row-menu"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                className="sb-menu-item"
                onClick={() => {
                  controller.togglePin(ws.id);
                  setOpenRowMenu(null);
                }}
              >
                <span className="sb-menu-item-leading">
                  <PinIcon size={12} filled={pinned} />
                  <span>{pinned ? "Unpin" : "Pin"}</span>
                </span>
              </button>

              {!ws.archived && onRenameChat && (
                <button type="button" role="menuitem" className="sb-menu-item"
                  disabled={editing !== null}
                  title={editing ? "Finish the current rename first" : undefined}
                  onClick={event => {
                    const row = event.currentTarget.closest<HTMLElement>(".sb-row");
                    setOpenRowMenu(null);
                    if (row) setEditing({ key: menuKey, row });
                  }}>
                  Rename…
                </button>
              )}

              {movable && (
                <button type="button" role="menuitem" className="sb-menu-item"
                  onClick={() => { setOpenRowMenu(null); moveChat.open(ws); }}>
                  Move to…
                </button>
              )}

              {!ws.archived && onArchiveChat && (
                <button
                  type="button"
                  role="menuitem"
                  className="sb-menu-item"
                  onClick={() => {
                    setOpenRowMenu(null);
                    onArchiveChat(ws.id);
                  }}
                >
                  Archive
                </button>
              )}

              {ws.archived && onRestoreWorkspace && (
                <button
                  type="button"
                  role="menuitem"
                  className="sb-menu-item"
                  onClick={() => {
                    onRestoreWorkspace(ws.id);
                    setOpenRowMenu(null);
                  }}
                >
                  <span>Restore session</span>
                </button>
              )}

              {onDeleteChat && (
                <button
                  type="button"
                  role="menuitem"
                  className="sb-menu-item"
                  onClick={() => {
                    setOpenRowMenu(null);
                    onDeleteChat(ws.id, ws.name);
                  }}
                >
                  Delete chat…
                </button>
              )}

              {canReorder && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="sb-menu-item"
                    disabled={!earlier}
                    onClick={() => move(earlier)}
                  >
                    Move up
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="sb-menu-item"
                    disabled={!later}
                    onClick={() => move(later)}
                  >
                    Move down
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  const shared = new Map<string, TeamProject>();
  for (const project of teamNavigation?.projects ?? [])
    for (const id of project.ids) shared.set(id, project);
  const teamRows = (project: TeamProject) => teamNavigation && <TeamRows project={project}
    navigation={teamNavigation} compact={compact} archived={sidebarState.visibility.showArchived} close={onCloseMobile} />;
  const teamPlus = (project: TeamProject) => (
    <button type="button" className="sb-more-btn sb-more-btn-inline" style={{ opacity: 1 }}
      aria-label={`New team chat in ${project.name}`} title="New team chat" disabled={!!project.unavailable}
      onClick={() => { project.open({ tree: "", chat: "" }); onCloseMobile?.(); }}>+</button>
  );

  const newChat = (projectId: string, inNewWorktree = false) => {
    if (inNewWorktree && onNewWorktreeChat) onNewWorktreeChat(projectId);
    else onNewChatInProject?.(projectId);
    onCloseMobile?.();
  };

  const accountOrderMenuItem = (scopeKey: string, name: string) =>
    Boolean(onOpenWorkspaceAccountOrder) && {
      label: "Account order",
      onSelect: () => {
        onOpenWorkspaceAccountOrder?.(scopeKey, name);
        onCloseMobile?.();
      },
    };

  const autoReviewMenuItem = (cwd: string | undefined) => {
    if (!onToggleWorkspaceAutoReview || !cwd) return false as const;
    const enabled = autoReviewWorkspaces?.has(cwd) ?? false;
    return {
      label: "Auto-review permissions",
      badge: { text: enabled ? "ON" : "OFF", active: enabled },
      onSelect: () => {
        onToggleWorkspaceAutoReview(cwd);
        onCloseMobile?.();
      },
    };
  };

  const sandboxMenuItem = (workspaceIds: readonly string[]) => {
    if (!onToggleWorkspaceSandbox || workspaceIds.length === 0) return false as const;
    const enabled = workspaceIds.some((id) => sandboxWorkspaceIds?.has(id));
    return {
      label: enabled ? "Disable OS sandbox (Workspace-Write)" : "Enable OS sandbox (Workspace-Write)",
      onSelect: () => {
        for (const id of workspaceIds) {
          onToggleWorkspaceSandbox(id, enabled ? "off" : "workspace-write");
        }
        onCloseMobile?.();
      },
    };
  };

  const renderAccountOrderButton = (scopeKey: string, name: string) => {
    if (!onOpenWorkspaceAccountOrder) return null;
    const hasCustom = customOrderScopes?.has(scopeKey) ?? false;
    return (
      <button
        type="button"
        className={`sb-more-btn sb-more-btn-inline${hasCustom ? " sb-has-custom-order" : ""}`}
        aria-label={`Account order for ${name}`}
        title={hasCustom ? `Custom account order for ${name}` : `Account order for ${name}`}
        onClick={(e) => {
          e.stopPropagation();
          onOpenWorkspaceAccountOrder(scopeKey, name);
          onCloseMobile?.();
        }}
      >
        <SettingsIcon size={12} />
      </button>
    );
  };

  const renderNewChatButton = (projectId: string, where: string, inNewWorktree = false) =>
    onNewChatInProject && (
      <button
        type="button"
        className="sb-more-btn sb-more-btn-inline"
        aria-label={`New chat in ${where}`}
        title={`New chat in ${where}`}
        onClick={(e) => {
          e.stopPropagation();
          newChat(projectId, inNewWorktree);
        }}
      >
        <span aria-hidden="true" style={{ fontSize: 14, lineHeight: 1 }}>
          +
        </span>
      </button>
    );

  const renderMenu = (
    menuKey: string,
    label: string,
    items: ReadonlyArray<
      | {
          label: string;
          disabled?: boolean;
          destructive?: boolean;
          badge?: { text: string; active?: boolean };
          onSelect: () => void;
        }
      | false
    >,
    extra?: ReactNode,
  ) => {
    const open = openRowMenu === menuKey;
    return (
      <>
        <button
          type="button"
          className="sb-more-btn sb-more-btn-inline"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={(e) => {
            e.stopPropagation();
            setDisplayMenuOpen(false);
            setOpenRowMenu(open ? null : menuKey);
          }}
        >
          <MoreIcon size={12} />
        </button>
        {open && (
          <div role="menu" aria-label={label} popover="manual" ref={positionMenu} className="sb-row-menu" onClick={(e) => e.stopPropagation()}>
            {items.map(
              (item) =>
                item && (
                  <button
                    key={item.label}
                    type="button"
                    role="menuitem"
                    className={
                      item.destructive
                        ? "sb-menu-item sb-remove-project"
                        : item.badge
                          ? `sb-menu-item sb-menu-item-toggle${item.badge.active ? " active" : ""}`
                          : "sb-menu-item"
                    }
                    disabled={item.disabled}
                    onClick={() => {
                      item.onSelect();
                      setOpenRowMenu(null);
                    }}
                  >
                    <span>{item.label}</span>
                    {item.badge && (
                      <span className={`sb-menu-badge${item.badge.active ? " on" : ""}`}>
                        {item.badge.text}
                      </span>
                    )}
                  </button>
                ),
            )}
            {extra}
          </div>
        )}
      </>
    );
  };

  const shareItem = (id: string) => {
    const onSelect = shareActions?.get(id);
    return onSelect ? { label: "Share…", onSelect } : false;
  };

  const removeItem = (name: string, home: string) =>
    Boolean(onRemoveProject) && {
      label: "Remove project…",
      destructive: true,
      onSelect: () => onRemoveProject?.(name, projectWorkspaceIds(home, controller.catalog.projects, places)),
    };

  const renderChats = (
    orderKey: string,
    { workspaces }: typeof projected.recents,
  ) => {
    if (workspaces.length === 0) {
      return <div className="sb-empty-note">No chats</div>;
    }
    const rows = nestByParent(workspaces);
    return (
      <SortableList
        items={rows}
        getKey={(row) => row.ws.id}
        enabled={isManualSort}
        destinations={onMoveChat ? {
          open: moveChat.dragging,
          start: (row, event, list) => moveChat.start(row.ws, event, list, isManualSort),
          end: moveChat.end,
        } : undefined}
        onReorder={(nextIds) => controller.reorderProjectWorkspaces(orderKey, nextIds)}
        className="sb-rows-list"
        renderItem={(row) => renderWorkspaceRow(rows, row, orderKey, isManualSort)}
      />
    );
  };

  const repositoryWorkspaces = (
    id: string,
    groups: typeof projected.projectGroups,
  ) =>
    sortWorkspaceSummaries(
      groups.flatMap((group) => group.workspaces),
      sidebarState.workspaceSort,
      sidebarState.workspaceOrderByProject[id] ?? [],
    );

  const renderRepository = (
    id: string,
    name: string,
    groups: typeof projected.projectGroups,
    index: number,
  ) => {
    const collapsed = collapsedProjects.has(id);
    // The main checkout sorts first; without one, any folder of the repository will do.
    const home = groups[0]!.project.id;
    // Dropping back on the same repository must not switch worktrees.
    const destination = groups.find(g => g.project.id === moveChat.chat?.projectId)?.project.id ?? home;
    const menuKey = `proj:${id}`;
    const moveBy = (delta: number) => moveBlockTo(arrayMove(blockIds, index, index + delta));
    const scopeKey = places.get(home)?.orderScopeId ?? id;
    const workspaces = repositoryWorkspaces(id, groups);
    const team = shared.get(home);
    return (
      <section aria-label={name} data-chat-project={destination}>
        <div className="sb-project-header" onContextMenu={showActions(menuKey)} data-menu-open={openRowMenu === menuKey ? "true" : undefined}>
          <SortableDragHandle ariaLabel={`Reorder project ${name}`} />
          <button
            type="button"
            className="sb-project-toggle"
            ref={revealProject === id ? revealTarget : undefined}
            aria-expanded={!collapsed}
            onClick={() => toggleProjectCollapsed(id)}
          >
            {team ? <TeamIcon /> : <FolderIcon size={14} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />}
            <span className="sb-project-name">{name}</span>
            <ChevronIcon size={11} rotated={collapsed} />
          </button>
          <div className="sb-trailing">
            <PluginSidebarBadges
              workspaceId={home}
              directory={groups[0]!.project.path ?? ""}
              name={name}
            />
            {renderAccountOrderButton(scopeKey, name)}
            {team ? teamPlus(team) : renderNewChatButton(home, name, true)}
            {renderMenu(menuKey, `Project actions for ${name}`, [
              Boolean(onNewChatInProject) && { label: "New chat", onSelect: () => newChat(home, true) },
              team ? { label: "Team", onSelect: team.manage } : shareItem(home),
              accountOrderMenuItem(scopeKey, name),
              autoReviewMenuItem(groups[0]!.project.path),
              !team && sandboxMenuItem(groups.map((g) => g.project.id)),
              Boolean(onNewWorktree) && {
                label: "New worktree",
                onSelect: () => {
                  onNewWorktree?.(home);
                  onCloseMobile?.();
                },
              },
              { label: "Move project up", disabled: index === 0, onSelect: () => moveBy(-1) },
              {
                label: "Move project down",
                disabled: index === blocks.length - 1,
                onSelect: () => moveBy(1),
              },
              removeItem(name, home),
            ], openRowMenu === menuKey && onNewChatInProject && groups
              .filter(group => !group.workspaces.length && places.get(group.project.id)?.git &&
                (group.project.id !== home || places.get(home)?.git?.linked || places.get(home)?.managed))
              .map(({ project }) => {
                const label = projectLabel(project.id);
                return (
                  <div key={project.id} role="group" aria-label={label} className="sb-checkout-actions">
                    <div className="sb-checkout-label">{label}</div>
                    <button type="button" role="menuitem" className="sb-menu-item"
                      onClick={() => { setOpenRowMenu(null); newChat(project.id); }}>
                      New chat here
                    </button>
                  </div>
                );
              }))}
          </div>
        </div>
        {!collapsed && (team ? teamRows(team) : renderChats(id, { workspaces, totalCount: workspaces.length }))}
      </section>
    );
  };

  const syncDotClass =
    connectionStatus === "connected"
      ? "sb-status-active"
      : connectionStatus === "offline"
        ? "sb-status-done"
        : "sb-status-needs_input";

  const syncLabel =
    connectionStatus === "offline"
      ? "Disconnected"
      : connectionStatus === "reconnecting" || connectionStatus === "connecting"
        ? "Connecting..."
        : isSaving
          ? `Saving v${sidebarState.version}...`
          : `v${sidebarState.version} synced`;

  const blocks = repositoryBlocks(projected.projectGroups, places);
  const extra = teamNavigation?.projects.filter(p =>
    !blocks.some(b => shared.get(b.kind === "repository" ? b.groups[0]!.project.id : b.group.project.id) === p));
  const blockIds = blocks.map((block) => block.id);
  const moveBlockTo = (order: string[]) => controller.reorderProjects(projectOrder(blocks, order));
  const pinnedRows = nestByParent(projected.pinnedWorkspaces);

  return (
    <aside ref={moveChat.sidebar} data-moving={moveChat.dragging || undefined} aria-label="Workspaces sidebar" className="sb-aside">
      {/* Header */}
      <div ref={headerRef} className="sb-header">
        <span className="sb-brand">Gomsoon</span>

        <div className="sb-header-actions">
          {onAddWorkspace && (
            <button
              type="button"
              className="sb-icon-btn"
              aria-label="Add workspace folder"
              title="Add workspace folder"
              onClick={() => {
                onAddWorkspace();
                onCloseMobile?.();
              }}
            >
              <span aria-hidden="true" style={{ fontSize: 16, lineHeight: 1 }}>
                +
              </span>
            </button>
          )}
          <button
            type="button"
            className="sb-icon-btn"
            aria-label="Organize and sort sidebar"
            aria-haspopup="menu"
            aria-expanded={displayMenuOpen}
            onClick={(e) => {
              e.stopPropagation();
              setOpenRowMenu(null);
              setDisplayMenuOpen((o) => !o);
            }}
          >
            <SlidersIcon size={14} />
            {hasNonDefaultView && <span className="sb-filter-dot" aria-hidden="true" />}
          </button>

          {mobileOpen && onCloseMobile && (
            <button
              type="button"
              className="sb-icon-btn"
              aria-label="Close sidebar"
              onClick={onCloseMobile}
            >
              <CloseIcon size={15} />
            </button>
          )}
        </div>

        {displayMenuOpen && (
          <div
            role="menu"
            aria-label="Organize sidebar"
            className="sb-popover"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sb-popover-heading">Sort chats by</div>
            {SORT_OPTIONS.map((option) => {
              const checked = sidebarState.workspaceSort === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  className="sb-menu-item"
                  onClick={() => {
                    const repoOrders: Record<string, string[]> = {};
                    for (const block of blocks) {
                      if (block.kind !== "repository") continue;
                      const ids = repositoryWorkspaces(block.id, block.groups).map((ws) => ws.id);
                      if (ids.length > 0) repoOrders[block.id] = ids;
                    }
                    controller.setWorkspaceSort(option.value, repoOrders);
                  }}
                >
                  <span>{option.label}</span>
                  {checked && <CheckIcon size={13} />}
                </button>
              );
            })}

            <div className="sb-popover-divider" role="separator" />

            <div className="sb-popover-heading">View</div>
            {VIEW_TOGGLES.map((toggle) => {
              const checked = sidebarState.visibility[toggle.key];
              return (
                <button
                  key={toggle.key}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={checked}
                  className="sb-menu-item"
                  onClick={() => controller.toggleVisibility(toggle.key)}
                >
                  <span>{toggle.label}</span>
                  {checked && <CheckIcon size={13} />}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Offline / Error banners */}
      {connectionStatus === "offline" && (
        <div role="alert" className="sb-alert">
          <span>Daemon offline</span>
          <button type="button" className="sb-alert-btn" onClick={phoneConnection ? onRetryPhone : controller.reconnect}>
            <RefreshIcon size={11} />
            <span>Retry</span>
          </button>
        </div>
      )}

      {errorMessage && connectionStatus !== "offline" && (
        <div role="alert" className="sb-alert">
          <span>{errorMessage}</span>
          <button type="button" className="sb-alert-btn" onClick={controller.dismissError}>
            Dismiss
          </button>
        </div>
      )}

      {(onNewChat || onOpenActivity || onOpenSchedules) && (
        <div className="sb-destinations">
          {onNewChat && (
            <button
              type="button"
              className="sb-destination"
              onClick={() => {
                onNewChat();
                onCloseMobile?.();
              }}
            >
              <span aria-hidden="true" style={{ fontSize: 19, width: 14 }}>＋</span>
              New chat
            </button>
          )}
          {onOpenActivity && (
            <button type="button" className="sb-destination" aria-current={activityActive ? "page" : undefined}
              onClick={onOpenActivity}>
              <svg width="14" height="14" viewBox="0 0 20 20" aria-hidden="true">
                <path d="M1 10h5l3-8 3 16 3-8h4" fill="none" stroke="currentColor" strokeWidth="1.6"/>
              </svg>
              <span>Activity</span>
            </button>
          )}
          {onOpenSchedules && (
            <button
              type="button"
              className="sb-destination"
              aria-current={schedulesActive ? "page" : undefined}
              onClick={() => {
                onOpenSchedules();
                onCloseMobile?.();
              }}
            >
              <ClockIcon size={14} />
              <span>Schedules</span>
            </button>
          )}
          {searchButton}
          {pluginDestinations}
        </div>
      )}

      {archivePanel ?? <>
      {(projected.pinnedWorkspaces.length > 0 || (menuChat && !controller.isPinned(menuChat.id))) && (
        <section aria-label="Pinned" className="sb-pinned-section">
          <div className="sb-section-label" data-chat-pin="true">Pinned</div>
          {menuChat && !controller.isPinned(menuChat.id) && (
            <button
              type="button"
              className="sb-pin-drop"
              onClick={() => moveChat.choose({ pin: true })}
            >
              <PinIcon size={12} filled />
              <span>Drop here to pin</span>
            </button>
          )}
          {projected.pinnedWorkspaces.length > 0 && (
            <SortableList
              items={pinnedRows}
              getKey={(row) => row.ws.id}
              enabled
              destinations={onMoveChat ? {
                open: moveChat.dragging,
                start: (row, event, list) => moveChat.start(row.ws, event, list, true),
                end: moveChat.end,
              } : undefined}
              onReorder={controller.reorderPinned}
              className="sb-rows-list"
              renderItem={(row) => renderWorkspaceRow(pinnedRows, row, "pinned", true)}
            />
          )}
        </section>
      )}

      <div className="sb-usage" inert={!!menuChat}>
        <UsageStrip />
      </div>

      <MacTabs />
      {/* Scrollable Navigation Rail */}
      <div className="sb-navigation">
      <nav aria-label="Projects and chats" className="sb-scroll" ref={moveChat.scroll} inert={!!menuChat}>
        <div className="sb-section-label">Projects</div>
        {extra?.map(project => {
          const id = "team:" + project.share;
          const collapsed = collapsedProjects.has(id);
          return <section key={id} aria-label={project.name}>
            <div className="sb-project-header">
              <button type="button" className="sb-project-toggle" aria-expanded={!collapsed}
                onClick={() => toggleProjectCollapsed(id)}>
                <TeamIcon />
                <span className="sb-project-name">{project.name}</span>
                <ChevronIcon size={11} rotated={collapsed} />
              </button>
              <div className="sb-trailing">
                {teamPlus(project)}
                {renderMenu(id, `Project actions for ${project.name}`, [{ label: "Team", onSelect: project.manage }])}
              </div>
            </div>
            {!collapsed && teamRows(project)}
          </section>;
        })}
        {extra?.length && !blocks.length ? null : controller.catalog.projects.length === 0 ? (
          <div className="sb-empty-card">
            <div className="sb-empty-card-title">No projects yet</div>
            <p className="sb-empty-card-desc">
              Import active CLI sessions from Claude, Codex, or Antigravity, or load sample
              workspaces to test synced ordering across devices.
            </p>
            {onOpenImport && (
              <button
                type="button"
                className="sb-primary-btn"
                style={{ marginBottom: 6 }}
                onClick={onOpenImport}
              >
                Import active CLI sessions
              </button>
            )}
            {onAddWorkspace && (
              <button
                type="button"
                className="sb-primary-btn"
                style={{ marginBottom: 6, marginLeft: onOpenImport ? 6 : 0 }}
                onClick={() => {
                  onAddWorkspace();
                  onCloseMobile?.();
                }}
              >
                + Add workspace
              </button>
            )}
            <button
              type="button"
              className="sb-primary-btn"
              onClick={() => void controller.loadSampleCatalog()}
            >
              Load sample workspaces
            </button>
          </div>
        ) : (
          <>
            {projected.projectGroups.length === 0 ? (
              <div className="sb-empty-note">All projects are hidden by current view filters.</div>
            ) : (
              <SortableList
                items={blocks}
                getKey={(block) => block.id}
                enabled
                onReorder={moveBlockTo}
                className="sb-projects-list"
                renderItem={(block, pIndex) => {
                  if (block.kind === "repository") {
                    return renderRepository(block.id, block.name, block.groups, pIndex);
                  }
                  const { group } = block;
                  const { project } = group;
                  const team = shared.get(project.id);
                  const collapsed = collapsedProjects.has(project.id);
                  const projMenuKey = `proj:${project.id}`;

                  const moveProjectBy = (delta: number) => {
                    const target = pIndex + delta;
                    if (target < 0 || target >= blockIds.length) return;
                    moveBlockTo(arrayMove(blockIds, pIndex, target));
                  };

                  const scopeKey = places.get(project.id)?.orderScopeId ?? project.id;
                  return (
                    <section aria-label={project.name} data-chat-project={project.id}>
                      <div
                        className="sb-project-header"
                        onContextMenu={showActions(projMenuKey)}
                        data-menu-open={openRowMenu === projMenuKey ? "true" : undefined}
                      >
                        <SortableDragHandle ariaLabel={`Reorder project ${project.name}`} />

                        <button
                          type="button"
                          className="sb-project-toggle"
                          ref={revealProject === project.id ? revealTarget : undefined}
                          aria-expanded={!collapsed}
                          onClick={() => toggleProjectCollapsed(project.id)}
                        >
                          {team ? <TeamIcon /> : <FolderIcon size={14} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />}
                          <span className="sb-project-name">{project.name}</span>
                          <ChevronIcon size={11} rotated={collapsed} />
                        </button>

                        <div className="sb-trailing">
                          <PluginSidebarBadges
                            workspaceId={project.id}
                            directory={project.path ?? ""}
                            name={project.name}
                          />
                          {renderAccountOrderButton(scopeKey, project.name)}
                          {team ? teamPlus(team) : renderNewChatButton(project.id, project.name)}
                          {renderMenu(projMenuKey, `Project actions for ${project.name}`, [
                            Boolean(onNewChatInProject) && {
                              label: "New chat",
                              onSelect: () => newChat(project.id),
                            },
                            team ? { label: "Team", onSelect: team.manage } : shareItem(project.id),
                            accountOrderMenuItem(scopeKey, project.name),
                            autoReviewMenuItem(project.path),
                            !team && sandboxMenuItem([project.id]),
                            {
                              label: "Move project up",
                              disabled: pIndex === 0,
                              onSelect: () => moveProjectBy(-1),
                            },
                            {
                              label: "Move project down",
                              disabled: pIndex === blockIds.length - 1,
                              onSelect: () => moveProjectBy(1),
                            },
                            removeItem(project.name, project.id),
                          ])}
                        </div>
                      </div>

                      {!collapsed && (team ? teamRows(team) : renderChats(group.project.id, group))}
                    </section>
                  );
                }}
              />
            )}
          </>
        )}
        <div className="sb-section-label sb-recents-label" data-chat-project="">Recents</div>
        {renderChats(RECENTS_ORDER_KEY, projected.recents)}
      </nav>
      {moveChat.preview}
      {menuChat && <ChatDestinations move={moveChat} controller={controller} places={places} />}
      </div>

      </>}
      <UpdateCard />
      {onToggleArchive && <div className="sb-archive-link">
        <button type="button" className="sb-destination" aria-expanded={!!archivePanel} onClick={onToggleArchive}>
          <ArchiveIcon size={15} /> Archived
        </button>
      </div>}

      {/* Footer */}
      <div className="sb-footer">
        <span className="sb-sync-label" style={{ visibility: connectionStatus === "quiet" ? "hidden" : undefined }}>
          <span
            className={`sb-status-dot ${syncDotClass}`}
            style={
              connectionStatus === "offline"
                ? { backgroundColor: "var(--status-danger)" }
                : undefined
            }
            aria-hidden="true"
          />
          <span>{syncLabel}</span>
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <button
            type="button"
            className="sb-icon-btn"
            aria-label="Settings"
            onClick={onOpenSettings}
          >
            <SettingsIcon size={14} />
          </button>
        </div>
      </div>

      {/* Screen-reader live region for reorder, pin, and filter announcements */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {controller.announcement}
      </div>
    </aside>
  );
});

type RenameChat = (id: string, title: string) => Promise<void>;

function RenameEditor({ chat, save, close }: {
  chat: WorkspaceSummary;
  save: RenameChat;
  close: () => void;
}) {
  const [draft, setDraft] = useState(chat.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const title = ChatTitleSchema.safeParse(draft);
  useLayoutEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  useBackHandler(true, () => { if (!saving) close(); });

  async function submit() {
    if (saving || !title.success) return;
    if (title.data === chat.name) return close();
    setSaving(true);
    setError("");
    try {
      await save(chat.id, title.data);
      close();
    } catch {
      setSaving(false);
      setError("Could not rename chat. Try again.");
      input.current?.focus();
    }
  }

  return (
    <div className="sb-rename" aria-busy={saving} onKeyDown={event => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && !saving) close();
      if (event.key === "Enter" && event.target === input.current) {
        event.preventDefault();
        void submit();
      }
    }}>
      <input ref={input} aria-label="Chat title" value={draft} readOnly={saving}
        aria-invalid={!title.success}
        onChange={event => { setDraft(event.target.value); setError(""); }} />
      <button type="button" aria-label="Cancel rename" title="Cancel" disabled={saving} onClick={close}>
        <CloseIcon />
      </button>
      <button type="button" aria-label="Save title" title="Save" disabled={saving || !title.success}
        onClick={() => void submit()}>
        <CheckIcon />
      </button>
      {!title.success && <span role="alert">{draft.trim() ? "Use 160 characters or fewer." : "Enter a title."}</span>}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
