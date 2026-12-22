import { arrayMove } from "@dnd-kit/sortable";
import type { SidebarWorkspaceSort, WorkspaceSummary } from "@gomsoon/protocol";
import { useEffect, useRef, useState } from "react";
import {
  ArchiveIcon,
  CheckIcon,
  ChevronIcon,
  CloseIcon,
  FolderIcon,
  MoreIcon,
  PinIcon,
  RefreshIcon,
  SettingsIcon,
  SlidersIcon,
} from "./SidebarIcons";
import { SortableDragHandle, SortableList } from "./SortableList";
import { formatRelativeAge } from "./sidebarActions";
import type { SidebarSyncController } from "./useDaemonSidebarSync";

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

export function Sidebar({
  controller,
  onSelectWorkspace,
  onOpenSettings,
  onOpenImport,
  onAddWorkspace,
  onNewChatInProject,
  onRestoreWorkspace,
  mobileOpen,
  onCloseMobile,
}: {
  controller: SidebarSyncController;
  onSelectWorkspace?: (workspaceId: string) => void;
  onOpenSettings?: () => void;
  onOpenImport?: () => void;
  onAddWorkspace?: () => void;
  onNewChatInProject?: (projectId: string) => void;
  onRestoreWorkspace?: (workspaceId: string) => void;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}) {
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
  const [openRowMenu, setOpenRowMenu] = useState<string | null>(null);
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set());
  const headerRef = useRef<HTMLDivElement>(null);

  const { sidebarState, projected, connectionStatus, isSaving, errorMessage } = controller;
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

  const toggleProjectCollapsed = (projectId: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const renderWorkspaceRow = (
    ws: WorkspaceSummary,
    scope: "pinned" | string,
    siblingIds: string[],
    index: number,
    canReorder: boolean,
  ) => {
    const selected = controller.selectedWorkspaceId === ws.id;
    const pinned = controller.isPinned(ws.id);
    const menuKey = `${scope}:${ws.id}`;
    const isMenuOpen = openRowMenu === menuKey;

    const moveBy = (delta: number) => {
      const target = index + delta;
      if (target < 0 || target >= siblingIds.length) return;
      const nextIds = arrayMove(siblingIds, index, target);
      if (scope === "pinned") controller.reorderPinned(nextIds);
      else controller.reorderProjectWorkspaces(scope, nextIds);
      setOpenRowMenu(null);
    };

    const rowClasses = [
      "sb-row",
      compact ? "sb-row-compact" : "",
      selected ? "sb-row-selected" : "",
      ws.archived ? "sb-row-archived" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div className={rowClasses} data-menu-open={isMenuOpen ? "true" : undefined}>
        {canReorder && <SortableDragHandle ariaLabel={`Reorder ${ws.name}`} />}

        <button
          type="button"
          className="sb-row-main"
          aria-current={selected ? "page" : undefined}
          onClick={() => {
            controller.selectWorkspace(ws.id);
            onSelectWorkspace?.(ws.id);
            onCloseMobile?.();
          }}
        >
          <span className={`sb-status-dot sb-status-${ws.status}`} aria-hidden="true" />
          <span className="sb-row-title">{ws.name}</span>
          {ws.archived && (
            <ArchiveIcon size={11} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
          )}
        </button>

        <div className="sb-trailing">
          <span className="sb-age">{formatRelativeAge(ws.updatedAt)}</span>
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

              {canReorder && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="sb-menu-item"
                    disabled={index === 0}
                    onClick={() => moveBy(-1)}
                  >
                    Move up
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="sb-menu-item"
                    disabled={index === siblingIds.length - 1}
                    onClick={() => moveBy(1)}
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

  const visibleProjectIds = projected.projectGroups.map((g) => g.project.id);
  const visiblePinnedIds = projected.pinnedWorkspaces.map((w) => w.id);

  return (
    <aside aria-label="Workspaces sidebar" className="sb-aside">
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
                  onClick={() => controller.setWorkspaceSort(option.value)}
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
          <button type="button" className="sb-alert-btn" onClick={controller.reconnect}>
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

      {/* Scrollable Navigation Rail */}
      <nav aria-label="Projects and chats" className="sb-scroll">
        {controller.catalog.projects.length === 0 ? (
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
            {projected.pinnedWorkspaces.length > 0 && (
              <section aria-label="Pinned" className="sb-pinned-section">
                <div className="sb-section-label">Pinned</div>
                <SortableList
                  items={projected.pinnedWorkspaces}
                  getKey={(ws) => ws.id}
                  enabled
                  onReorder={controller.reorderPinned}
                  className="sb-rows-list"
                  renderItem={(ws, index) =>
                    renderWorkspaceRow(ws, "pinned", visiblePinnedIds, index, true)
                  }
                />
              </section>
            )}

            <div className="sb-section-label">Projects</div>

            {projected.projectGroups.length === 0 ? (
              <div className="sb-empty-note">All projects are hidden by current view filters.</div>
            ) : (
              <SortableList
                items={projected.projectGroups}
                getKey={(group) => group.project.id}
                enabled
                onReorder={controller.reorderProjects}
                className="sb-projects-list"
                renderItem={(group, pIndex) => {
                  const { project, workspaces, totalCount } = group;
                  const collapsed = collapsedProjects.has(project.id);
                  const projMenuKey = `proj:${project.id}`;
                  const isProjMenuOpen = openRowMenu === projMenuKey;
                  const wsIds = workspaces.map((w) => w.id);

                  const moveProjectBy = (delta: number) => {
                    const target = pIndex + delta;
                    if (target < 0 || target >= visibleProjectIds.length) return;
                    controller.reorderProjects(arrayMove(visibleProjectIds, pIndex, target));
                    setOpenRowMenu(null);
                  };

                  return (
                    <section aria-label={project.name}>
                      <div
                        className="sb-project-header"
                        data-menu-open={isProjMenuOpen ? "true" : undefined}
                      >
                        <SortableDragHandle ariaLabel={`Reorder project ${project.name}`} />

                        <button
                          type="button"
                          className="sb-project-toggle"
                          aria-expanded={!collapsed}
                          onClick={() => toggleProjectCollapsed(project.id)}
                        >
                          <FolderIcon size={14} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
                          <span className="sb-project-name">{project.name}</span>
                          <ChevronIcon size={11} rotated={collapsed} />
                        </button>

                        <div className="sb-trailing">
                          {onNewChatInProject && (
                            <button
                              type="button"
                              className="sb-more-btn sb-more-btn-inline"
                              aria-label={`New chat in ${project.name}`}
                              title={`New chat in ${project.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onNewChatInProject(project.id);
                                onCloseMobile?.();
                              }}
                            >
                              <span aria-hidden="true" style={{ fontSize: 14, lineHeight: 1 }}>
                                +
                              </span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="sb-more-btn sb-more-btn-inline"
                            aria-label={`Project actions for ${project.name}`}
                            aria-haspopup="menu"
                            aria-expanded={isProjMenuOpen}
                            onClick={(e) => {
                              e.stopPropagation();
                              setDisplayMenuOpen(false);
                              setOpenRowMenu(isProjMenuOpen ? null : projMenuKey);
                            }}
                          >
                            <MoreIcon size={12} />
                          </button>

                          {isProjMenuOpen && (
                            <div
                              role="menu"
                              aria-label={`Project actions for ${project.name}`}
                              className="sb-row-menu"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {onNewChatInProject && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="sb-menu-item"
                                  onClick={() => {
                                    onNewChatInProject(project.id);
                                    setOpenRowMenu(null);
                                    onCloseMobile?.();
                                  }}
                                >
                                  New chat
                                </button>
                              )}
                              <button
                                type="button"
                                role="menuitem"
                                className="sb-menu-item"
                                disabled={pIndex === 0}
                                onClick={() => moveProjectBy(-1)}
                              >
                                Move project up
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                className="sb-menu-item"
                                disabled={pIndex === visibleProjectIds.length - 1}
                                onClick={() => moveProjectBy(1)}
                              >
                                Move project down
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      {!collapsed &&
                        (workspaces.length === 0 ? (
                          <div className="sb-empty-note">
                            {totalCount > 0 ? "Chats are in Pinned" : "No chats"}
                          </div>
                        ) : (
                          <SortableList
                            items={workspaces}
                            getKey={(ws) => ws.id}
                            enabled={isManualSort}
                            onReorder={(nextIds) =>
                              controller.reorderProjectWorkspaces(project.id, nextIds)
                            }
                            className="sb-rows-list"
                            renderItem={(ws, index) =>
                              renderWorkspaceRow(ws, project.id, wsIds, index, isManualSort)
                            }
                          />
                        ))}
                    </section>
                  );
                }}
              />
            )}
          </>
        )}
      </nav>

      {/* Footer */}
      <div className="sb-footer">
        <span className="sb-sync-label">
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
          {onOpenImport && (
            <button
              type="button"
              className="sb-icon-btn"
              aria-label="Import active CLI sessions"
              title="Import active CLI sessions"
              onClick={onOpenImport}
            >
              <RefreshIcon size={13} />
            </button>
          )}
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
}
