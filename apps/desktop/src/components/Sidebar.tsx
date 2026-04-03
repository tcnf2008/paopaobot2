import React from "react";
import type { WorkspaceSnapshot } from "@paopao/shared";

interface SidebarProps {
  workspace: WorkspaceSnapshot | null;
  busyLabel: string | null;
  errorText: string | null;
  onOpenWorkspace: () => void;
}

export function Sidebar({ workspace, busyLabel, errorText, onOpenWorkspace }: SidebarProps) {
  return (
    <aside className="sidebar">
      <div>
        <div className="eyebrow">泡泡Bot</div>
        <h1>Desktop MVP Slice</h1>
        <p className="sidebar-copy">
          第二条切片已接入真实工具。当前支持 `Read`、`Grep`、`Bash`，并会把工具调用写入 SQLite。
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
        <div className="section-label">Runtime Status</div>
        <div>{busyLabel ?? "Idle"}</div>
        {errorText ? <div className="error-text">{errorText}</div> : null}
      </div>
    </aside>
  );
}
