import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragOverlay,
  type DragStartEvent,
  type DragEndEvent
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { WorkspaceSidebarGroup, WorkspaceSnapshot } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";
import { WorkspaceFoldersModal } from "./WorkspaceFoldersModal";
import { isImeKeyboardEvent } from "./chat/imeHandling";
import {
  buildSidebarSessionTree,
  collectSidebarAncestorSessionIds,
  type SidebarSessionTreeNode
} from "./sidebarSessionTree";

type SidebarProps = {
  onOpenSettings: () => void;
  onOpenSkills: () => void;
  isSkillsView: boolean;
  onOpenAutomation: () => void;
  isAutomationView: boolean;
  onOpenChatView: () => void;
};

type WorkspaceGroupItemProps = {
  activeSessionId: string | null;
  activeWorkspaceId: string | null;
  group: WorkspaceSidebarGroup;
  pendingDeleteKey: string | null;
  menuWorkspaceId: string | null;
  menuRef: React.RefObject<HTMLDivElement | null>;
  editingSessionKey: string | null;
  editingTitle: string;
  sessionMenuKey: string | null;
  onCreateSession: (workspaceId: string) => void;
  onSelectSession: (workspaceId: string, sessionId: string) => void;
  onBeginRename: (workspaceId: string, sessionId: string, currentTitle: string) => void;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: (workspaceId: string, sessionId: string) => Promise<void>;
  onCancelRename: () => void;
  onDeleteSession: (workspaceId: string, sessionId: string) => Promise<void>;
  onCloseWorkspace: (workspaceId: string) => void;
  onOpenWorkspaceInFinder: (workspaceId: string) => void;
  onManageFolders: (workspaceId: string) => void;
  onSetWorkspaceCollapsed: (workspaceId: string, isCollapsed: boolean) => void;
  onSetWorkspaceOverflowExpanded: (workspaceId: string, isExpanded: boolean) => void;
  onSetWorkspaceSessionListMode: (workspaceId: string, mode: "default" | "automation") => void;
  setMenuWorkspaceId: React.Dispatch<React.SetStateAction<string | null>>;
  setPendingDeleteKey: React.Dispatch<React.SetStateAction<string | null>>;
  setSessionMenuKey: React.Dispatch<React.SetStateAction<string | null>>;
};

const VISIBLE_SESSION_COUNT = 10;
const CHILD_SESSION_INDENT_PX = 18;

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

function isAutomationSession(session: WorkspaceSidebarGroup["sessions"][number]): boolean {
  return session.sessionOrigin === "automation";
}
function WorkspaceGroupItem({
  activeSessionId,
  activeWorkspaceId,
  group,
  pendingDeleteKey,
  menuWorkspaceId,
  menuRef,
  editingSessionKey,
  editingTitle,
  sessionMenuKey,
  onCreateSession,
  onSelectSession,
  onBeginRename,
  onRenameTitleChange,
  onCommitRename,
  onCancelRename,
  onDeleteSession,
  onCloseWorkspace,
  onOpenWorkspaceInFinder,
  onManageFolders,
  onSetWorkspaceCollapsed,
  onSetWorkspaceOverflowExpanded,
  onSetWorkspaceSessionListMode,
  setMenuWorkspaceId,
  setPendingDeleteKey,
  setSessionMenuKey
}: WorkspaceGroupItemProps) {
  const actions = usePaopaoActions();
  const [collapsedSessionIds, setCollapsedSessionIds] = useState<Record<string, boolean>>({});
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging
  } = useSortable({
    id: group.workspace.id
  });
  const isActiveWorkspace = group.workspace.id === activeWorkspaceId;
  const isMenuOpen = menuWorkspaceId === group.workspace.id;
  const filteredSessions = useMemo(
    () =>
      group.sessions.filter((session) =>
        group.sessionListMode === "automation" ? isAutomationSession(session) : !isAutomationSession(session)
      ),
    [group.sessionListMode, group.sessions]
  );
  const sessionTree = useMemo(() => buildSidebarSessionTree(filteredSessions), [filteredSessions]);
  const visibleSessionNodes = group.isOverflowExpanded
    ? sessionTree
    : sessionTree.slice(0, VISIBLE_SESSION_COUNT);
  const hiddenCount = Math.max(0, sessionTree.length - visibleSessionNodes.length);

  useEffect(() => {
    const ancestorIds = collectSidebarAncestorSessionIds(
      filteredSessions,
      isActiveWorkspace ? activeSessionId : null
    );
    if (ancestorIds.length === 0) {
      return;
    }

    setCollapsedSessionIds((current) => {
      let changed = false;
      const nextState = { ...current };
      for (const sessionId of ancestorIds) {
        if (nextState[sessionId]) {
          nextState[sessionId] = false;
          changed = true;
        }
      }
      return changed ? nextState : current;
    });
  }, [activeSessionId, filteredSessions, isActiveWorkspace]);

  function renderSessionNode(node: SidebarSessionTreeNode, depth = 0): React.ReactNode {
    const item = node.session;
    const deleteKey = `${group.workspace.id}:${item.id}`;
    const sessionMenuKeyValue = `${group.workspace.id}:${item.id}`;
    const isPendingDelete = pendingDeleteKey === deleteKey;
    const isActiveSession = item.id === activeSessionId && group.workspace.id === activeWorkspaceId;
    const isEditing = editingSessionKey === sessionMenuKeyValue;
    const isSessionMenuOpen = sessionMenuKey === sessionMenuKeyValue;
    const hasChildren = node.children.length > 0;
    const isCollapsed = hasChildren ? collapsedSessionIds[item.id] !== false : false;
    const hasActiveDescendant = hasChildren
      ? node.children.some((child) => {
          const stack = [child];
          while (stack.length > 0) {
            const current = stack.pop();
            if (!current) {
              continue;
            }
            if (current.session.id === activeSessionId) {
              return true;
            }
            stack.push(...current.children);
          }
          return false;
        })
      : false;

    return (
      <React.Fragment key={item.id}>
        <div
          className={`session-row ${item.sessionOrigin === "automation" ? "automation" : "common"} ${isActiveSession ? "active" : ""} ${hasActiveDescendant ? "branch-active" : ""} ${depth > 0 ? "child" : "root"}`}
          style={{
            marginLeft: `${depth * CHILD_SESSION_INDENT_PX}px`
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenuWorkspaceId(null);
            setPendingDeleteKey(null);
            setSessionMenuKey(isSessionMenuOpen ? null : sessionMenuKeyValue);
          }}
        >
          {hasChildren ? (
            <button
              type="button"
              className={`session-tree-toggle ${isCollapsed ? "collapsed" : ""}`}
              title={isCollapsed ? "展开子会话" : "收起子会话"}
              aria-label={isCollapsed ? `展开 ${item.title} 的子会话` : `收起 ${item.title} 的子会话`}
              onClick={() => {
                setCollapsedSessionIds((current) => ({
                  ...current,
                  [item.id]: !isCollapsed
                }));
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="9 18 15 12 9 6" />
              </svg>
            </button>
          ) : (
            <span className="session-tree-spacer" aria-hidden="true" />
          )}

          {isEditing ? (
            <div className="session-rename-form">
              <div className="session-item-icon">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </div>
              <input
                autoFocus
                className="session-rename-input"
                value={editingTitle}
                onChange={(event) => onRenameTitleChange(event.target.value)}
                onBlur={() => {
                  void onCommitRename(group.workspace.id, item.id);
                }}
                onKeyDown={(event) => {
                  if (isImeKeyboardEvent(event)) {
                    return;
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void onCommitRename(group.workspace.id, item.id);
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    onCancelRename();
                  }
                }}
              />
            </div>
          ) : (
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
              <div className="session-item-title">{item.title}</div>
              {hasChildren ? <div className="session-child-count">{node.children.length}</div> : null}
            </button>
          )}

          <div className="session-actions">
            <span className={`session-time ${isPendingDelete ? "hidden" : ""}`}>
              {formatRelativeTime(item.updatedAt)}
            </span>
            {isSessionMenuOpen ? (
              <div className="session-menu" ref={menuRef}>
                <button
                  type="button"
                  className="workspace-menu-item"
                  onClick={() => {
                    setSessionMenuKey(null);
                    onBeginRename(group.workspace.id, item.id, item.title);
                  }}
                >
                  重命名
                </button>
              </div>
            ) : null}
            <button
              type="button"
              className={`session-delete-button ${isPendingDelete ? "confirm" : ""}`}
              title={isPendingDelete ? "再次点击确认删除" : "删除会话"}
              onClick={async () => {
                setSessionMenuKey(null);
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
        </div>

        {hasChildren && !isCollapsed ? node.children.map((child) => renderSessionNode(child, depth + 1)) : null}
      </React.Fragment>
    );
  }

  const workspaceTooltip = useMemo(() => {
    const folders = group.workspace.folders;
    if (folders && folders.length > 1) {
      return `${group.workspace.name} (${folders.length} 个挂载目录):\n${folders.map((f) => f.path).join("\n")}`;
    }
    return `${group.workspace.name}\n${group.workspace.rootPath || ""}`;
  }, [group.workspace]);

  return (
    <section
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition
      }}
      className={`workspace-group ${isActiveWorkspace ? "active" : ""} ${isDragging ? "dragging" : ""}`}
    >
      <div className="workspace-group-header">
        <button
          type="button"
          className="workspace-main-button"
          onClick={() => onSetWorkspaceCollapsed(group.workspace.id, !group.isCollapsed)}
          title={workspaceTooltip}
          aria-expanded={!group.isCollapsed}
          aria-label={`${group.workspace.name}，${group.isCollapsed ? "已折叠" : "已展开"}`}
        >
          <span className={`workspace-chevron ${group.isCollapsed ? "collapsed" : ""}`}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </span>
          <span className="workspace-folder">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            </svg>
          </span>
          <span className="workspace-title">
            {group.workspace.name}
          </span>
          {group.workspace.folders && group.workspace.folders.length > 1 ? (
            <span className="workspace-folders-count" title={`已挂载 ${group.workspace.folders.length} 个文件夹`}>
              {group.workspace.folders.length}
            </span>
          ) : null}
        </button>

        <div className={`workspace-actions ${isMenuOpen ? "menu-open" : ""}`} ref={isMenuOpen ? menuRef : undefined}>
          <button
            type="button"
            className="icon-button mini-action"
            title={`在 ${group.workspace.name} 中新建会话`}
            aria-label={`在 ${group.workspace.name} 中新建会话`}
            onClick={() => onCreateSession(group.workspace.id)}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
              <path d="M12 5v14" />
              <path d="M5 12h14" />
            </svg>
          </button>
          {group.sessionListMode === "automation" ? (
            <button
              type="button"
              className="icon-button mini-action active"
              title="切换到常规会话列表"
              aria-label="切换到常规会话列表"
              onClick={() => onSetWorkspaceSessionListMode(group.workspace.id, "default")}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
              </svg>
            </button>
          ) : null}
          <button
            type="button"
            className="icon-button mini-action"
            title="更多操作"
            aria-label={`更多操作：${group.workspace.name}`}
            aria-haspopup="menu"
            aria-expanded={isMenuOpen}
            onClick={() => setMenuWorkspaceId(isMenuOpen ? null : group.workspace.id)}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="5" cy="12" r="2" />
              <circle cx="12" cy="12" r="2" />
              <circle cx="19" cy="12" r="2" />
            </svg>
          </button>
          <button
            type="button"
            className="icon-button mini-action workspace-sort-handle"
            title="拖拽排序"
            aria-label={`拖拽排序 ${group.workspace.name}`}
            {...attributes}
            {...listeners}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M10 6h10" />
              <path d="M10 12h10" />
              <path d="M10 18h10" />
              <path d="M4 6h.01" />
              <path d="M4 12h.01" />
              <path d="M4 18h.01" />
            </svg>
          </button>

          {isMenuOpen ? (
            <div className="workspace-menu" role="menu">
              <button
                type="button"
                className="workspace-menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuWorkspaceId(null);
                  onManageFolders(group.workspace.id);
                }}
              >
                管理文件夹...
              </button>
              <button
                type="button"
                className="workspace-menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuWorkspaceId(null);
                  void actions.addWorkspaceFolders(group.workspace.id);
                }}
              >
                添加文件夹到工作区...
              </button>
              <button
                type="button"
                className="workspace-menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuWorkspaceId(null);
                  onOpenWorkspaceInFinder(group.workspace.id);
                }}
              >
                在访达中打开
              </button>
              <button
                type="button"
                className="workspace-menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuWorkspaceId(null);
                  onSetWorkspaceSessionListMode(
                    group.workspace.id,
                    group.sessionListMode === "automation" ? "default" : "automation"
                  );
                }}
              >
                {group.sessionListMode === "automation" ? "切换到常规会话" : "切换到自动化会话"}
              </button>
              <button
                type="button"
                className="workspace-menu-item"
                role="menuitem"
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
                role="menuitem"
                onClick={() => {
                  setMenuWorkspaceId(null);
                  onCloseWorkspace(group.workspace.id);
                }}
              >
                关闭工作区
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {!group.isCollapsed ? (
        <div className="workspace-session-list">
          {group.sessionListMode === "automation" ? (
            <div className="workspace-session-mode-label">自动化会话</div>
          ) : null}
          {visibleSessionNodes.map((node) => renderSessionNode(node))}

          {visibleSessionNodes.length === 0 ? (
            <div className="workspace-session-empty">
              {group.sessionListMode === "automation" ? "还没有自动化会话。" : "还没有常规会话。"}
            </div>
          ) : null}

          {hiddenCount > 0 ? (
            <button
              type="button"
              className="session-overflow-button"
              onClick={() => onSetWorkspaceOverflowExpanded(group.workspace.id, true)}
            >
              展开其余 {hiddenCount} 个
            </button>
          ) : null}

          {group.isOverflowExpanded && filteredSessions.length > VISIBLE_SESSION_COUNT ? (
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
}

export function Sidebar({
  onOpenSettings,
  onOpenSkills,
  isSkillsView,
  onOpenAutomation,
  isAutomationView,
  onOpenChatView
}: SidebarProps) {
  const sidebar = usePaopaoSelector((state) => state.sidebar);
  const workspace = usePaopaoSelector((state) => state.workspace);
  const session = usePaopaoSelector((state) => state.session);
  const busyLabel = usePaopaoSelector((state) => state.busyLabel);
  const errorText = usePaopaoSelector((state) => state.errorText);
  const actions = usePaopaoActions();
  const [menuWorkspaceId, setMenuWorkspaceId] = useState<string | null>(null);
  const [pendingDeleteKey, setPendingDeleteKey] = useState<string | null>(null);
  const [sessionMenuKey, setSessionMenuKey] = useState<string | null>(null);
  const [editingSessionKey, setEditingSessionKey] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const [manageFoldersWorkspaceId, setManageFoldersWorkspaceId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8
      }
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates
    })
  );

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
      const target = event.target instanceof Node ? event.target : null;
      if (!target) return;
      const el = target instanceof Element ? target : target.parentElement;
      if (!el) return;
      if (
        el.closest(".workspace-menu") ||
        el.closest(".session-menu") ||
        el.closest("[aria-haspopup='menu']")
      ) {
        return;
      }
      setMenuWorkspaceId(null);
      setSessionMenuKey(null);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuWorkspaceId(null);
        setSessionMenuKey(null);
        setEditingSessionKey(null);
        setPendingDeleteKey(null);
      }
    };

    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const activeWorkspaceId = sidebar.activeWorkspaceId ?? workspace?.id ?? null;
  const activeSessionId = sidebar.activeSessionId ?? session?.id ?? null;
  const orderedWorkspaceIds = sidebar.groups.map((group) => group.workspace.id);

  async function handleCommitRename(workspaceId: string, sessionId: string): Promise<void> {
    const nextTitle = editingTitle.trim();
    if (!nextTitle) {
      setEditingTitle("");
      setEditingSessionKey(null);
      return;
    }

    try {
      await actions.renameSession(workspaceId, sessionId, nextTitle);
      setEditingSessionKey(null);
      setEditingTitle("");
    } catch {
      // Error state is surfaced by the store; keep editing mode active.
    }
  }

  function handleCancelRename(): void {
    setEditingSessionKey(null);
    setEditingTitle("");
  }

  function handleDragEnd(event: DragEndEvent): void {
    const { active, over } = event;
    setActiveDragId(null);
    if (!over || active.id === over.id) {
      return;
    }

    const oldIndex = orderedWorkspaceIds.indexOf(String(active.id));
    const newIndex = orderedWorkspaceIds.indexOf(String(over.id));
    if (oldIndex === -1 || newIndex === -1) {
      return;
    }

    void actions.reorderWorkspaces(arrayMove(orderedWorkspaceIds, oldIndex, newIndex));
  }

  function handleDragStart(event: DragStartEvent): void {
    setActiveDragId(String(event.active.id));
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="eyebrow">泡泡Bot</div>
      </div>

      <div className="sessions-section">
        <div className="section-header">
          <div className="section-header-left">
            <div className="section-title">工作区</div>
          </div>
          <button
            className="icon-button mini-action section-header-add-btn"
            onClick={() => void actions.openWorkspace()}
            disabled={!!busyLabel}
            title="打开工作区"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
              <path d="M12 5v14" />
              <path d="M5 12h14" />
            </svg>
          </button>
        </div>

        {busyLabel ? <div className="sidebar-banner">{busyLabel}</div> : null}
        {errorText ? <div className="error-text sidebar-error">{errorText}</div> : null}

        {sidebar.groups.length === 0 ? (
          <div className="workspace-placeholder">还没有打开的工作区。</div>
        ) : (
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
            <SortableContext items={orderedWorkspaceIds} strategy={verticalListSortingStrategy}>
              <div className="workspace-group-list">
                {sidebar.groups.map((group) => (
                  <WorkspaceGroupItem
                    key={group.workspace.id}
                    activeSessionId={activeSessionId}
                    activeWorkspaceId={activeWorkspaceId}
                    group={group}
                    pendingDeleteKey={pendingDeleteKey}
                    menuWorkspaceId={menuWorkspaceId}
                    menuRef={menuRef}
                    editingSessionKey={editingSessionKey}
                    editingTitle={editingTitle}
                    sessionMenuKey={sessionMenuKey}
                    onCreateSession={(workspaceId) => void actions.createSession(workspaceId)}
                    onSelectSession={(workspaceId, sessionId) => {
                      onOpenChatView();
                      void actions.selectSession(workspaceId, sessionId);
                    }}
                    onBeginRename={(_workspaceId, sessionId, currentTitle) => {
                      setEditingSessionKey(`${group.workspace.id}:${sessionId}`);
                      setEditingTitle(currentTitle);
                    }}
                    onRenameTitleChange={setEditingTitle}
                    onCommitRename={handleCommitRename}
                    onCancelRename={handleCancelRename}
                    onDeleteSession={(workspaceId, sessionId) => actions.deleteSession(workspaceId, sessionId)}
                    onCloseWorkspace={(workspaceId) => void actions.closeWorkspace(workspaceId)}
                    onOpenWorkspaceInFinder={(workspaceId) => void actions.openWorkspaceInFinder(workspaceId)}
                    onManageFolders={setManageFoldersWorkspaceId}
                    onSetWorkspaceCollapsed={(workspaceId, isCollapsed) =>
                      void actions.setWorkspaceCollapsed(workspaceId, isCollapsed)
                    }
                    onSetWorkspaceOverflowExpanded={(workspaceId, isExpanded) =>
                      void actions.setWorkspaceOverflowExpanded(workspaceId, isExpanded)
                    }
                    onSetWorkspaceSessionListMode={(workspaceId, mode) =>
                      void actions.setWorkspaceSessionListMode(workspaceId, mode)
                    }
                    setMenuWorkspaceId={setMenuWorkspaceId}
                    setPendingDeleteKey={setPendingDeleteKey}
                    setSessionMenuKey={setSessionMenuKey}
                  />
                ))}
              </div>
            </SortableContext>
            <DragOverlay>
              {activeDragId ? (
                <WorkspaceGroupItem
                  activeSessionId={activeSessionId}
                  activeWorkspaceId={activeWorkspaceId}
                  group={sidebar.groups.find(g => g.workspace.id === activeDragId)!}
                  pendingDeleteKey={pendingDeleteKey}
                  menuWorkspaceId={menuWorkspaceId}
                  menuRef={menuRef}
                  editingSessionKey={editingSessionKey}
                  editingTitle={editingTitle}
                  sessionMenuKey={sessionMenuKey}
                  onCreateSession={() => {}}
                  onSelectSession={() => {}}
                  onBeginRename={() => {}}
                  onRenameTitleChange={() => {}}
                  onCommitRename={async () => {}}
                  onCancelRename={() => {}}
                  onDeleteSession={async () => {}}
                  onCloseWorkspace={() => {}}
                  onOpenWorkspaceInFinder={() => {}}
                  onManageFolders={() => {}}
                  onSetWorkspaceCollapsed={() => {}}
                  onSetWorkspaceOverflowExpanded={() => {}}
                  onSetWorkspaceSessionListMode={() => {}}
                  setMenuWorkspaceId={() => {}}
                  setPendingDeleteKey={() => {}}
                  setSessionMenuKey={() => {}}
                />
              ) : null}
            </DragOverlay>
          </DndContext>
        )}
      </div>

      <div className="sidebar-footer">
        <button
          className={`footer-action-item ${isAutomationView ? "active" : ""}`}
          onClick={onOpenAutomation}
          title="自动化"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
          </svg>
          <span>自动化</span>
        </button>
        <button
          className={`footer-action-item ${isSkillsView ? "active" : ""}`}
          onClick={onOpenSkills}
          title="技能库"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
            <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
          </svg>
          <span>技能库</span>
        </button>
        <button
          className="footer-action-item"
          onClick={onOpenSettings}
          title="设置"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 8.91 4.6H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9c.36.49.79.83 1.51 1H21a2 2 0 1 1 0 4h-.09c-.72.17-1.15.51-1.51 1z" />
          </svg>
          <span>设置</span>
        </button>
      </div>

      {manageFoldersWorkspaceId ? (
        <WorkspaceFoldersModal
          workspaceId={manageFoldersWorkspaceId}
          onClose={() => setManageFoldersWorkspaceId(null)}
        />
      ) : null}
    </aside>
  );
}
