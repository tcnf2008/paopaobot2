import React, { useState } from "react";
import type { WorkspaceSnapshot } from "@paopao/shared";
import { usePaopaoActions } from "../state/paopaoStore";

type WorkspaceFoldersModalProps = {
  workspace: WorkspaceSnapshot;
  onClose: () => void;
};

export function WorkspaceFoldersModal({ workspace, onClose }: WorkspaceFoldersModalProps): React.JSX.Element {
  const actions = usePaopaoActions();
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(workspace.name);
  const [isAdding, setIsAdding] = useState(false);

  const handleSaveName = async () => {
    if (nameDraft.trim() && nameDraft.trim() !== workspace.name) {
      await actions.renameWorkspace(workspace.id, nameDraft.trim());
    }
    setEditingName(false);
  };

  const handleAddFolders = async () => {
    setIsAdding(true);
    try {
      await actions.addWorkspaceFolders(workspace.id);
    } finally {
      setIsAdding(false);
    }
  };

  const handleSetDefault = async (folderId: string) => {
    await actions.setWorkspaceDefaultFolder(workspace.id, folderId);
  };

  const handleRemove = async (folderId: string) => {
    if (workspace.folders.length <= 1) {
      if (!window.confirm("这是工作区中唯一的文件夹，移除后工作区将不包含任何物理目录。确定要移除吗？")) {
        return;
      }
    }
    await actions.removeWorkspaceFolder(workspace.id, folderId);
  };

  const handleOpenFolderInFinder = async (folderPath: string) => {
    await actions.openWorkspaceInFinder(workspace.id, folderPath);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-container workspace-folders-modal"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: "600px",
          width: "90%",
          backgroundColor: "var(--color-bg-primary, #1e1e24)",
          color: "var(--color-text-primary, #ffffff)",
          borderRadius: "8px",
          padding: "24px",
          boxShadow: "0 8px 32px rgba(0, 0, 0, 0.4)",
          border: "1px solid var(--color-border, #33333f)"
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "20px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            {editingName ? (
              <div style={{ display: "flex", gap: "6px" }}>
                <input
                  type="text"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleSaveName();
                    if (e.key === "Escape") setEditingName(false);
                  }}
                  autoFocus
                  style={{
                    padding: "4px 8px",
                    borderRadius: "4px",
                    border: "1px solid var(--color-accent, #3b82f6)",
                    background: "var(--color-bg-secondary, #2a2a36)",
                    color: "inherit"
                  }}
                />
                <button
                  type="button"
                  onClick={() => void handleSaveName()}
                  style={{ padding: "4px 8px", borderRadius: "4px", cursor: "pointer" }}
                >
                  保存
                </button>
              </div>
            ) : (
              <>
                <h3 style={{ margin: 0, fontSize: "18px", fontWeight: 600 }}>{workspace.name}</h3>
                <button
                  type="button"
                  onClick={() => {
                    setNameDraft(workspace.name);
                    setEditingName(true);
                  }}
                  title="重命名工作区"
                  style={{
                    background: "none",
                    border: "none",
                    cursor: "pointer",
                    color: "var(--color-text-muted, #8e8e9e)",
                    padding: "2px"
                  }}
                >
                  ✎
                </button>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: "none",
              border: "none",
              cursor: "pointer",
              color: "var(--color-text-muted, #8e8e9e)",
              fontSize: "18px"
            }}
          >
            ✕
          </button>
        </div>

        <p style={{ margin: "0 0 16px 0", fontSize: "13px", color: "var(--color-text-muted, #8e8e9e)" }}>
          管理当前工作区挂载的物理项目目录。Agent 可在这些目录下读写代码并跨目录搜索。
        </p>

        <div style={{ display: "flex", flexDirection: "column", gap: "10px", maxHeight: "360px", overflowY: "auto", marginBottom: "20px" }}>
          {workspace.folders.length === 0 ? (
            <div style={{ padding: "20px", textAlign: "center", color: "var(--color-text-muted, #8e8e9e)" }}>
              当前工作区未挂载任何物理文件夹。
            </div>
          ) : (
            workspace.folders.map((folder) => {
              const isDefault = folder.id === workspace.defaultFolderId || folder.isDefaultCwd;
              return (
                <div
                  key={folder.id}
                  style={{
                    padding: "12px",
                    borderRadius: "6px",
                    background: "var(--color-bg-secondary, #262633)",
                    border: isDefault ? "1px solid var(--color-accent, #3b82f6)" : "1px solid var(--color-border, #33333f)",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center"
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0, marginRight: "12px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <span style={{ fontWeight: 600, fontSize: "14px" }}>{folder.name}</span>
                      {isDefault && (
                        <span
                          style={{
                            fontSize: "11px",
                            padding: "2px 6px",
                            borderRadius: "4px",
                            backgroundColor: "var(--color-accent, #3b82f6)",
                            color: "#fff"
                          }}
                        >
                          默认命令目录
                        </span>
                      )}
                    </div>
                    <div
                      title={folder.path}
                      style={{
                        fontSize: "12px",
                        color: "var(--color-text-muted, #8e8e9e)",
                        marginTop: "4px",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap"
                      }}
                    >
                      {folder.path}
                    </div>
                  </div>

                  <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
                    {!isDefault && (
                      <button
                        type="button"
                        onClick={() => void handleSetDefault(folder.id)}
                        style={{
                          fontSize: "12px",
                          padding: "4px 8px",
                          borderRadius: "4px",
                          border: "1px solid var(--color-border, #444)",
                          background: "transparent",
                          color: "inherit",
                          cursor: "pointer"
                        }}
                      >
                        设为默认
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleRemove(folder.id)}
                      title="从此工作区解绑（不删除物理文件）"
                      style={{
                        fontSize: "12px",
                        padding: "4px 8px",
                        borderRadius: "4px",
                        border: "1px solid #ef4444",
                        background: "transparent",
                        color: "#ef4444",
                        cursor: "pointer"
                      }}
                    >
                      解绑
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderTop: "1px solid var(--color-border, #333)", paddingTop: "16px" }}>
          <button
            type="button"
            onClick={() => void handleAddFolders()}
            disabled={isAdding}
            style={{
              padding: "8px 16px",
              borderRadius: "6px",
              border: "none",
              backgroundColor: "var(--color-accent, #3b82f6)",
              color: "#fff",
              fontWeight: 500,
              cursor: isAdding ? "not-allowed" : "pointer"
            }}
          >
            {isAdding ? "正在选择..." : "+ 添加文件夹到此工作区"}
          </button>

          <button
            type="button"
            onClick={onClose}
            style={{
              padding: "8px 16px",
              borderRadius: "6px",
              border: "1px solid var(--color-border, #444)",
              background: "transparent",
              color: "inherit",
              cursor: "pointer"
            }}
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
