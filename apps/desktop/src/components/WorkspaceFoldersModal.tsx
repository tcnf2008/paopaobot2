import React, { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { WorkspaceSnapshot, WorkspaceFolderSnapshot } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";
import { isImeKeyboardEvent } from "./chat/imeHandling";

type WorkspaceFoldersModalProps = {
  workspaceId: string;
  onClose: () => void;
  workspace?: WorkspaceSnapshot;
};

export function WorkspaceFoldersModal({
  workspaceId,
  workspace: initialWorkspace,
  onClose
}: WorkspaceFoldersModalProps): React.JSX.Element | null {
  const actions = usePaopaoActions();
  const targetId = workspaceId || initialWorkspace?.id;

  const currentWorkspace = usePaopaoSelector((state) => {
    if (!targetId) return null;
    return (
      state.sidebar.groups.find((g) => g.workspace.id === targetId)?.workspace ??
      (state.workspace?.id === targetId ? state.workspace : null) ??
      initialWorkspace ??
      null
    );
  });

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(currentWorkspace?.name ?? "");
  const [isAdding, setIsAdding] = useState(false);
  const [isSavingName, setIsSavingName] = useState(false);
  const [operatingFolderId, setOperatingFolderId] = useState<string | null>(null);
  const [copiedFolderId, setCopiedFolderId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // 若工作区已不存在，自动关闭弹窗
  useEffect(() => {
    if (!currentWorkspace) {
      onClose();
    }
  }, [currentWorkspace, onClose]);

  // 同步工作区最新名称
  useEffect(() => {
    if (!editingName && currentWorkspace) {
      setNameDraft(currentWorkspace.name);
    }
  }, [currentWorkspace?.name, editingName]);

  // 组件卸载时清理定时器
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // 按 Escape 键直接关闭模态弹窗（编辑态时优先退出编辑）
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (editingName) {
          event.preventDefault();
          setEditingName(false);
          return;
        }
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, editingName]);

  if (!currentWorkspace) {
    return null;
  }

  const handleSaveName = async () => {
    if (isSavingName) return;
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === currentWorkspace.name) {
      setEditingName(false);
      return;
    }
    setIsSavingName(true);
    try {
      await actions.renameWorkspace(currentWorkspace.id, trimmed);
    } finally {
      setIsSavingName(false);
      setEditingName(false);
    }
  };

  const handleAddFolders = async () => {
    if (isAdding) return;
    setIsAdding(true);
    try {
      await actions.addWorkspaceFolders(currentWorkspace.id);
    } finally {
      setIsAdding(false);
    }
  };

  const handleSetDefault = async (folderId: string) => {
    if (operatingFolderId) return;
    setOperatingFolderId(folderId);
    try {
      await actions.setWorkspaceDefaultFolder(currentWorkspace.id, folderId);
    } finally {
      setOperatingFolderId(null);
    }
  };

  const handleRemove = async (folderId: string) => {
    if (operatingFolderId) return;
    if (currentWorkspace.folders.length <= 1) {
      if (
        !window.confirm(
          "这是工作区中唯一的文件夹。移除后工作区将不包含任何物理目录。\n\n提示：解绑仅从当前工作区移出索引，不会删除您本地硬盘上的任何物理代码文件。确定要移除吗？"
        )
      ) {
        return;
      }
    }
    setOperatingFolderId(folderId);
    try {
      await actions.removeWorkspaceFolder(currentWorkspace.id, folderId);
    } finally {
      setOperatingFolderId(null);
    }
  };

  const handleOpenFolderInFinder = async (folderPath: string) => {
    await actions.openWorkspaceInFinder(currentWorkspace.id, folderPath);
  };

  const handleCopyPath = async (folder: WorkspaceFolderSnapshot) => {
    try {
      await navigator.clipboard.writeText(folder.path);
      setCopiedFolderId(folder.id);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedFolderId((prev) => (prev === folder.id ? null : prev));
        copyTimerRef.current = null;
      }, 1500);
    } catch (err) {
      console.error("复制路径失败:", err);
    }
  };

  const foldersCount = currentWorkspace.folders.length;
  const canSaveName = nameDraft.trim().length > 0 && nameDraft.trim() !== currentWorkspace.name;

  return createPortal(
    <div className="workspace-folders-backdrop" role="presentation" onClick={onClose}>
      <section
        className="workspace-folders-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`管理工作区 ${currentWorkspace.name} 的挂载目录`}
        aria-labelledby="workspace-folders-title-container"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶部标题栏 */}
        <div className="workspace-folders-header">
          <div className="workspace-folders-title-wrap">
            <div id="workspace-folders-title-container" className="workspace-folders-title-row">
              <span className="workspace-folders-icon">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                </svg>
              </span>

              {editingName ? (
                <div className="workspace-folders-rename-form">
                  <input
                    type="text"
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeKeyboardEvent(e)) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleSaveName();
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        setEditingName(false);
                      }
                    }}
                    autoFocus
                    disabled={isSavingName}
                    aria-label="工作区名称"
                    className="workspace-folders-rename-input"
                  />
                  <button
                    type="button"
                    className="primary-button"
                    style={{ padding: "4px 10px", fontSize: "12px" }}
                    onClick={() => void handleSaveName()}
                    disabled={!canSaveName || isSavingName}
                  >
                    {isSavingName ? "保存中..." : "保存"}
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ padding: "4px 8px", fontSize: "12px" }}
                    onClick={() => setEditingName(false)}
                    disabled={isSavingName}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <>
                  <h3 id="workspace-folders-title" className="workspace-folders-name">
                    {currentWorkspace.name}
                  </h3>
                  <button
                    type="button"
                    onClick={() => {
                      setNameDraft(currentWorkspace.name);
                      setEditingName(true);
                    }}
                    title="重命名工作区"
                    className="workspace-folders-rename-btn"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                    </svg>
                  </button>
                </>
              )}

              <span className="workspace-folders-count-badge">
                {foldersCount} 个挂载目录
              </span>
            </div>

            <p className="workspace-folders-desc">
              管理当前工作区挂载的项目物理目录。Agent 可在这些目录下读写代码并跨目录搜索。命令行工具默认在标记为【默认命令目录】的路径下执行。
            </p>
          </div>

          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="关闭管理文件夹弹窗"
            title="关闭 (Esc)"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {/* 目录列表 */}
        <div className="workspace-folders-list-container">
          {foldersCount === 0 ? (
            <div className="workspace-folders-empty">
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ marginBottom: "8px", opacity: 0.6 }}>
                <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
              </svg>
              <div>当前工作区未挂载任何物理文件夹。</div>
              <div style={{ fontSize: "12px", marginTop: "4px" }}>请点击下方“+ 添加文件夹”挂载项目代码。</div>
            </div>
          ) : (
            currentWorkspace.folders.map((folder) => {
              const isDefault = folder.id === currentWorkspace.defaultFolderId || folder.isDefaultCwd;
              const isCopied = copiedFolderId === folder.id;
              const isOperating = operatingFolderId === folder.id;

              return (
                <div
                  key={folder.id}
                  className={`workspace-folder-card ${isDefault ? "is-default" : ""}`}
                >
                  <div className="workspace-folder-card-main">
                    <div className="workspace-folder-card-left">
                      <span className="workspace-folders-icon">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                        </svg>
                      </span>
                      <span className="workspace-folder-card-name" title={folder.name}>
                        {folder.name}
                      </span>
                    </div>

                    {isDefault && (
                      <span className="workspace-folder-default-badge">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                        默认命令目录 (CWD)
                      </span>
                    )}
                  </div>

                  {/* 物理绝对路径与复制 */}
                  <div className="workspace-folder-path-box">
                    <span className="workspace-folder-path-text" title={folder.path}>
                      {folder.path}
                    </span>
                    <button
                      type="button"
                      className={`workspace-folder-copy-btn ${isCopied ? "copied" : ""}`}
                      onClick={() => void handleCopyPath(folder)}
                      title="复制绝对路径"
                    >
                      {isCopied ? (
                        <>
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                          <span>已复制</span>
                        </>
                      ) : (
                        <>
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                          </svg>
                          <span>复制路径</span>
                        </>
                      )}
                    </button>
                  </div>

                  {/* 快捷操作行 */}
                  <div className="workspace-folder-actions-row">
                    <div className="workspace-folder-action-left">
                      <button
                        type="button"
                        className="workspace-folder-action-btn"
                        onClick={() => void handleOpenFolderInFinder(folder.path)}
                        title="在系统文件管理器中打开此文件夹"
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                          <polyline points="15 3 21 3 21 9" />
                          <line x1="10" y1="14" x2="21" y2="3" />
                        </svg>
                        <span>在访达中打开</span>
                      </button>

                      {!isDefault && (
                        <button
                          type="button"
                          className="workspace-folder-action-btn set-default"
                          onClick={() => void handleSetDefault(folder.id)}
                          disabled={isOperating}
                          title="将 Agent 默认 Bash 执行目录切换到此文件夹"
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                          <span>{isOperating ? "设置中..." : "设为默认"}</span>
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      className="workspace-folder-action-btn danger"
                      onClick={() => void handleRemove(folder.id)}
                      disabled={isOperating}
                      title="从此工作区解绑（仅移出索引，不删除物理文件）"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                      <span>{isOperating ? "解绑中..." : "解绑"}</span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* 底部按钮栏 */}
        <div className="workspace-folders-footer">
          <button
            type="button"
            className="primary-button"
            onClick={() => void handleAddFolders()}
            disabled={isAdding}
          >
            {isAdding ? (
              <span>正在选择文件夹...</span>
            ) : (
              <>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
                <span>添加文件夹到此工作区</span>
              </>
            )}
          </button>

          <div className="workspace-folders-footer-tip">
            💡 解绑仅移出当前工作区，不删除本地文件
          </div>

          <button
            type="button"
            className="secondary-button"
            onClick={onClose}
          >
            完成
          </button>
        </div>
      </section>
    </div>,
    document.body
  );
}
