import React, { useEffect, useMemo, useRef, useState } from "react";
import type { SessionSnapshot, SidebarSnapshot, WorkspaceSnapshot } from "@paopao/shared";

type SidebarProps = {
  sidebar: SidebarSnapshot;
  workspace: WorkspaceSnapshot | null;
  session: SessionSnapshot | null;
  busyLabel: string | null;
  errorText: string | null;
  onOpenWorkspace: () => void;
  onCreateSession: (workspaceId: string) => void;
  onSelectSession: (workspaceId: string, sessionId: string) => void;
  onDeleteSession: (workspaceId: string, sessionId: string) => void;
  onCloseWorkspace: (workspaceId: string) => void;
  onOpenWorkspaceInFinder: (workspaceId: string) => void;
  onReorderWorkspaces: (workspaceIds: string[]) => void;
  onSetWorkspaceCollapsed: (workspaceId: string, isCollapsed: boolean) => void;
  onSetWorkspaceOverflowExpanded: (workspaceId: string, isExpanded: boolean) => void;
  onOpenSettings: () => void;
};

const VISIBLE_SESSION_COUNT = 10;

function formatRelativeTime(value: string): string {
  const target = new Date(value).getTime();
  if (Number.isNaN(target)) {
    return "";
  }

  const deltaSeconds = Math.max(0, Math.floor((Date.now() - target) / 1000));
  if (deltaSeconds < 60) {
    return "刚刚";
  }

  const deltaMinutes = Math.floor(deltaSeconds / 60);
  if (deltaMinutes < 60) {
    return `${deltaMinutes} 分钟前`;
  }

  const deltaHours = Math.floor(deltaMinutes / 60);
  if (deltaHours < 24) {
    return `${deltaHours} 小时前`;
  }

  const deltaDays = Math.floor(deltaHours / 24);
  if (deltaDays < 7) {
    return `${deltaDays} 天前`;
  }

  const deltaWeeks = Math.floor(deltaDays / 7);
  if (deltaWeeks < 5) {
    return `${deltaWeeks} 周前`;
  }

  return new Date(value).toLocaleDateString();
}

function formatSessionSecondaryText(session: SessionSnapshot): string {
  const statusLabel = session.status.replace(/_/g, " ");
  const timeLabel = formatRelativeTime(session.updatedAt);
  return [statusLabel, timeLabel].filter(Boolean).join(" · ");
}

export function Sidebar({
  sidebar,
  workspace,
  session,
  busyLabel,
  errorText,
  onOpenWorkspace,
  onCreateSession,
  onSelectSession,
  onDeleteSession,
  onCloseWorkspace,
  onOpenWorkspaceInFinder,
  onReorderWorkspaces,
  onSetWorkspaceCollapsed,
  onSetWorkspaceOverflowExpanded,
  onOpenSettings
}: SidebarProps) {
  const [menuWorkspaceId, setMenuWorkspaceId] = useState<string | null>(null);
  const [pendingDeleteKey, setPendingDeleteKey] = useState<string | null>(null);
  const [draggingWorkspaceId, setDraggingWorkspaceId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pendingDeleteKey) {
      return;
    }

    const timer = window.setTimeout(() => {
      setPendingDeleteKey(null);
    }, 3000);

    return () => window.clearTimeout(timer);
  }, [pendingDeleteKey]);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      if (menuRef.current && event.target instanceof Node && !menuRef.current.contains(event.target)) {
        setMenuWorkspaceId(null);
      }
    };

    window.addEventListener("mousedown", handlePointerDown);
    return () => window.removeEventListener("mousedown", handlePointerDown);
  }, []);

  const activeWorkspaceId = sidebar.activeWorkspaceId ?? workspace?.id ?? null;
  const activeSessionId = sidebar.activeSessionId ?? session?.id ?? null;

  const orderedWorkspaceIds = useMemo(
    () => sidebar.groups.map((group) => group.workspace.id),
    [sidebar.groups]
  );

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div>
          <div className="eyebrow">泡泡Bot</div>
          <h1>Workspace Navigator</h1>
          <p className="sidebar-copy">多个项目并列管理，任意 session 一跳切换。</p>
        </div>
        <button className="icon-button mini-action" onClick={onOpenSettings} title="Settings">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 8.91 4.6H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9c.36.49.79.83 1.51 1H21a2 2 0 1 1 0 4h-.09c-.72.17-1.15.51-1.51 1z" />
          </svg>
        </button>
      </div>

      <div className="sidebar-toolbar">
        <button className="primary-button sidebar-open-button" onClick={onOpenWorkspace} disabled={!!busyLabel}>
          Open Workspace
        </button>
        {busyLabel ? <div className="sidebar-banner">{busyLabel}</div> : null}
        {errorText ? <div className="error-text sidebar-error">{errorText}</div> : null}
      </div>

      <div className="sessions-section">
        <div className="section-header">
          <div className="section-label">Workspaces</div>
          <div className="sidebar-summary">
            {sidebar.groups.length} 个项目 · {sidebar.groups.reduce((sum, group) => sum + group.sessions.length, 0)} 个会话
          </div>
        </div>

        {sidebar.groups.length === 0 ? (
          <div className="workspace-placeholder">还没有打开的 workspace。</div>
        ) : (
          <div className="workspace-group-list">
            {sidebar.groups.map((group) => {
              const isActiveWorkspace = group.workspace.id === activeWorkspaceId;
              const isMenuOpen = menuWorkspaceId === group.workspace.id;
              const visibleSessions = group.isOverflowExpanded
                ? group.sessions
                : group.sessions.slice(0, VISIBLE_SESSION_COUNT);
              const hiddenCount = Math.max(0, group.sessions.length - visibleSessions.length);

              return (
                <section
                  key={group.workspace.id}
                  className={`workspace-group ${isActiveWorkspace ? "active" : ""} ${
                    draggingWorkspaceId === group.workspace.id ? "dragging" : ""
                  }`}
                  draggable
                  onDragStart={() => {
                    setDraggingWorkspaceId(group.workspace.id);
                    setMenuWorkspaceId(null);
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (!draggingWorkspaceId || draggingWorkspaceId === group.workspace.id) {
                      setDraggingWorkspaceId(null);
                      return;
                    }

                    const nextIds = [...orderedWorkspaceIds];
                    const fromIndex = nextIds.indexOf(draggingWorkspaceId);
                    const toIndex = nextIds.indexOf(group.workspace.id);
                    if (fromIndex === -1 || toIndex === -1) {
                      setDraggingWorkspaceId(null);
                      return;
                    }
                    nextIds.splice(fromIndex, 1);
                    nextIds.splice(toIndex, 0, draggingWorkspaceId);
                    setDraggingWorkspaceId(null);
                    onReorderWorkspaces(nextIds);
                  }}
                  onDragEnd={() => setDraggingWorkspaceId(null)}
                >
                  <div className="workspace-group-header">
                    <button
                      type="button"
                      className="workspace-main-button"
                      onClick={() => onSetWorkspaceCollapsed(group.workspace.id, !group.isCollapsed)}
                      title={group.isCollapsed ? "展开会话列表" : "折叠会话列表"}
                    >
                      <span className={`workspace-chevron ${group.isCollapsed ? "collapsed" : ""}`}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <polyline points="9 18 15 12 9 6" />
                        </svg>
                      </span>
                      <span className="workspace-folder">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                        </svg>
                      </span>
                      <span className="workspace-title-block">
                        <span className="workspace-title">{group.workspace.name}</span>
                        <span className="workspace-path-line">{group.workspace.rootPath}</span>
                      </span>
                    </button>

                    <div className="workspace-actions" ref={isMenuOpen ? menuRef : undefined}>
                      <button
                        type="button"
                        className="icon-button mini-action"
                        title={`在 ${group.workspace.name} 中新建会话`}
                        onClick={() => onCreateSession(group.workspace.id)}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                          <path d="M12 5v14" />
                          <path d="M5 12h14" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="icon-button mini-action"
                        title="Workspace 菜单"
                        onClick={() => setMenuWorkspaceId(isMenuOpen ? null : group.workspace.id)}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                          <circle cx="5" cy="12" r="2" />
                          <circle cx="12" cy="12" r="2" />
                          <circle cx="19" cy="12" r="2" />
                        </svg>
                      </button>

                      {isMenuOpen ? (
                        <div className="workspace-menu">
                          <button
                            type="button"
                            className="workspace-menu-item"
                            onClick={() => {
                              setMenuWorkspaceId(null);
                              onOpenWorkspaceInFinder(group.workspace.id);
                            }}
                          >
                            Open in Finder
                          </button>
                          <button
                            type="button"
                            className="workspace-menu-item"
                            onClick={() => {
                              setMenuWorkspaceId(null);
                              onCreateSession(group.workspace.id);
                            }}
                          >
                            创建新会话
                          </button>
                          <button
                            type="button"
                            className="workspace-menu-item danger"
                            onClick={() => {
                              setMenuWorkspaceId(null);
                              onCloseWorkspace(group.workspace.id);
                            }}
                          >
                            关闭 Workspace
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {!group.isCollapsed ? (
                    <div className="workspace-session-list">
                      {visibleSessions.map((item) => {
                        const deleteKey = `${group.workspace.id}:${item.id}`;
                        const isPendingDelete = pendingDeleteKey === deleteKey;
                        const isActiveSession =
                          item.id === activeSessionId && group.workspace.id === activeWorkspaceId;

                        return (
                          <div
                            key={item.id}
                            className={`session-row ${isActiveSession ? "active" : ""}`}
                          >
                            <button
                              type="button"
                              className="session-main-button"
                              onClick={() => onSelectSession(group.workspace.id, item.id)}
                            >
                              <div className="session-item-icon">
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                                </svg>
                              </div>
                              <div className="session-item-body">
                                <div className="session-item-title">{item.title}</div>
                                <div className="session-item-meta">
                                  <span className={`status-dot status-${item.status}`} />
                                  <span>{formatSessionSecondaryText(item)}</span>
                                </div>
                              </div>
                              {item.messageCount > 0 ? (
                                <div className="session-item-badge">{item.messageCount}</div>
                              ) : null}
                            </button>

                            <button
                              type="button"
                              className={`session-delete-button ${isPendingDelete ? "confirm" : ""}`}
                              title={isPendingDelete ? "再次点击确认删除" : "删除会话"}
                              onClick={async () => {
                                if (!isPendingDelete) {
                                  setPendingDeleteKey(deleteKey);
                                  return;
                                }
                                setPendingDeleteKey(null);
                                await onDeleteSession(group.workspace.id, item.id);
                              }}
                            >
                              {isPendingDelete ? "确认" : "删"}
                            </button>
                          </div>
                        );
                      })}

                      {hiddenCount > 0 ? (
                        <button
                          type="button"
                          className="session-overflow-button"
                          onClick={() => onSetWorkspaceOverflowExpanded(group.workspace.id, true)}
                        >
                          展开其余 {hiddenCount} 个
                        </button>
                      ) : null}

                      {group.isOverflowExpanded && group.sessions.length > VISIBLE_SESSION_COUNT ? (
                        <button
                          type="button"
                          className="session-overflow-button"
                          onClick={() => onSetWorkspaceOverflowExpanded(group.workspace.id, false)}
                        >
                          收起
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
