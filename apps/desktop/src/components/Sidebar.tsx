import React from "react";
import type { SessionSnapshot, TaskSnapshot, WorkspaceSnapshot } from "@paopao/shared";

type SidebarProps = {
  workspace: WorkspaceSnapshot | null;
  session: SessionSnapshot | null;
  sessions: SessionSnapshot[];
  tasks: TaskSnapshot[];
  busyLabel: string | null;
  errorText: string | null;
  onOpenWorkspace: () => void;
  onCreateSession: () => void;
  onSelectSession: (sessionId: string) => void;
};

export function Sidebar({
  workspace,
  session: currentSession,
  sessions,
  tasks,
  busyLabel,
  errorText,
  onOpenWorkspace,
  onCreateSession,
  onSelectSession
}: SidebarProps) {
  return (
    <aside className="sidebar">
      <div>
        <div className="eyebrow">泡泡Bot</div>
        <h1>Session Runtime</h1>
        <p className="sidebar-copy">
          当前运行时已经切到 session + transcript 主链路，具备 session history 和显式状态机。
        </p>
      </div>

      <div className="sidebar-actions">
        <button className="primary-button" onClick={onOpenWorkspace} disabled={!!busyLabel}>
          Open Workspace
        </button>
      </div>

      <div className="workspace-card">
        <div className="section-label">Current Workspace</div>
        {workspace ? (
          <div className="workspace-info">
            <div className="workspace-name">{workspace.name}</div>
            <div className="workspace-path">{workspace.rootPath}</div>
          </div>
        ) : (
          <div className="workspace-placeholder">No workspace selected.</div>
        )}
      </div>

      <div className="sessions-section">
        <div className="section-header">
          <div className="section-label">Sessions</div>
          {workspace ? (
            <button
              className="icon-button mini-action"
              onClick={onCreateSession}
              disabled={!!busyLabel}
              title="New Session"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>
          ) : null}
        </div>

        {sessions.length === 0 ? (
          <div className="workspace-placeholder">No sessions yet.</div>
        ) : (
          <div className="session-list">
            {sessions.map((item) => (
              <button
                key={item.id}
                className={`session-item ${item.id === currentSession?.id ? "active" : ""}`}
                onClick={() => onSelectSession(item.id)}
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
                    {item.status}
                  </div>
                </div>
                {item.messageCount > 0 ? (
                  <div className="session-item-badge">{item.messageCount}</div>
                ) : null}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="status-box">
        <div className="section-label">Runtime Status</div>
        <div className="status-row">
          <span className={`status-dot status-${busyLabel ? "busy" : currentSession?.status ?? "idle"}`} />
          <span>{busyLabel ?? currentSession?.status ?? "idle"}</span>
        </div>
        <div className="detail-summary">
          {sessions.filter((item) => item.kind === "sidechain").length} sidechains · {tasks.length} tasks
        </div>
        {errorText ? <div className="error-text">{errorText}</div> : null}
      </div>
    </aside>
  );
}
