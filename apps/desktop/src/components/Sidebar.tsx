import React from "react";
import type { SessionSnapshot, WorkspaceSnapshot } from "@paopao/shared";

type SidebarProps = {
  workspace: WorkspaceSnapshot | null;
  session: SessionSnapshot | null;
  busyLabel: string | null;
  errorText: string | null;
  onOpenWorkspace: () => void;
};

export function Sidebar({
  workspace,
  session,
  busyLabel,
  errorText,
  onOpenWorkspace
}: SidebarProps) {
  return (
    <aside className="sidebar">
      <div>
        <div className="eyebrow">泡泡Bot</div>
        <h1>Session Runtime</h1>
        <p className="sidebar-copy">
          当前运行时已经切到 session + transcript 主链路，不再维护 task 列表，也不再依赖 SQLite。
        </p>
      </div>

      <button className="primary-button" onClick={onOpenWorkspace} disabled={!!busyLabel}>
        Open Workspace
      </button>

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

      <div className="status-box">
        <div className="section-label">Session Status</div>
        <div>{busyLabel ?? session?.status ?? "idle"}</div>
        {errorText ? <div className="error-text">{errorText}</div> : null}
      </div>
    </aside>
  );
}
