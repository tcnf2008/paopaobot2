import React from "react";
import type { SessionSnapshot, WorkspaceSnapshot } from "@paopao/shared";

type SidebarProps = {
  workspace: WorkspaceSnapshot | null;
  session: SessionSnapshot | null;
  sessions: SessionSnapshot[];
  busyLabel: string | null;
  errorText: string | null;
  onOpenWorkspace: () => void;
  onCreateSession: () => void;
  onSelectSession: (sessionId: string) => void;
};

export function Sidebar({
  workspace,
  session,
  sessions,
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
          当前运行时已经切到 session + transcript 主链路，具备 session history、context compaction 和显式状态机。
        </p>
      </div>

      <button className="primary-button" onClick={onOpenWorkspace} disabled={!!busyLabel}>
        Open Workspace
      </button>

      {workspace ? (
        <button className="primary-button" onClick={onCreateSession} disabled={!!busyLabel}>
          New Session
        </button>
      ) : null}

      <div className="workspace-card">
        <div className="section-label">Current Workspace</div>
        {workspace ? (
          <>
            <div className="workspace-name">{workspace.name}</div>
            <div className="workspace-path">{workspace.rootPath}</div>
          </>
        ) : (
          <div className="workspace-placeholder">No workspace selected.</div>
        )}
      </div>

      <div className="workspace-card">
        <div className="section-label">Sessions</div>
        {sessions.length === 0 ? (
          <div className="workspace-placeholder">No sessions yet.</div>
        ) : (
          <div style={{ display: "grid", gap: "8px" }}>
            {sessions.map((item) => (
              <button
                key={item.id}
                className="icon-button"
                style={{
                  justifyContent: "space-between",
                  width: "100%",
                  border: item.id === session?.id ? "1px solid rgba(255,255,255,0.35)" : undefined
                }}
                onClick={() => onSelectSession(item.id)}
              >
                <span style={{ textAlign: "left" }}>
                  {item.title}
                  <br />
                  <small>{item.status}</small>
                </span>
                <span>{item.messageCount}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="status-box">
        <div className="section-label">Session Status</div>
        <div>{busyLabel ?? session?.status ?? "idle"}</div>
        {errorText ? <div className="error-text">{errorText}</div> : null}
      </div>
    </aside>
  );
}
