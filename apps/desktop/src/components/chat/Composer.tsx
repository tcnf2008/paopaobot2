import React, { useEffect, useRef, useState } from "react";
import TextareaAutosize from "react-textarea-autosize";

interface ComposerProps {
  sessionId: string | null;
  disabled: boolean;
  canCancel?: boolean;
  onSend: (draft: string) => Promise<void>;
  onCancel?: () => Promise<void>;
}

export function Composer({ sessionId, disabled, canCancel = false, onSend, onCancel }: ComposerProps) {
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draft = sessionId ? draftsBySession[sessionId] ?? "" : "";

  useEffect(() => {
    if (!sessionId || disabled) {
      return;
    }

    textareaRef.current?.focus();
  }, [disabled, sessionId]);

  function setDraft(nextDraft: string | ((previous: string) => string)): void {
    if (!sessionId) {
      return;
    }

    setDraftsBySession((current) => {
      const previous = current[sessionId] ?? "";
      const resolved = typeof nextDraft === "function" ? nextDraft(previous) : nextDraft;

      if (!resolved) {
        const { [sessionId]: _removed, ...rest } = current;
        return rest;
      }

      return {
        ...current,
        [sessionId]: resolved
      };
    });
  }

  const handleSend = async () => {
    if (disabled || isSending || !draft.trim()) {
      return;
    }

    setIsSending(true);
    try {
      await onSend(draft);
      setDraft("");
    } finally {
      setIsSending(false);
      textareaRef.current?.focus();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFiles(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) {
      const filePaths = files
        .map((f) => {
          const fileWithPath = f as File & { path?: string };
          return fileWithPath.path || f.name;
        })
        .join(" ");
      setDraft((prev) => (prev ? `${prev} ${filePaths} ` : `${filePaths} `));
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!isDraggingFiles) {
      setIsDraggingFiles(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) {
      return;
    }
    setIsDraggingFiles(false);
  };

  return (
    <div
      className={`composer ${isDraggingFiles ? "composer-dragging" : ""}`}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
    >
      <TextareaAutosize
        ref={textareaRef}
        minRows={1}
        maxRows={10}
        placeholder="描述一个目标，Enter 发送，Shift+Enter 换行，拖拽文件可插入路径"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        disabled={disabled || isSending}
      />
      <div className="composer-footer">
        <div className="composer-hint-row">
          <span className="composer-hint">
            {sessionId && draft ? "草稿会跟随当前会话保留" : "Enter 发送，Shift+Enter 换行，Cmd/Ctrl+K 打开命令面板"}
          </span>
          {isDraggingFiles ? <span className="composer-drop-indicator">释放以插入文件路径</span> : null}
        </div>
        <div className="composer-actions">
          {canCancel && onCancel ? (
            <button
              type="button"
              className="composer-action-button composer-action-button-stop"
              disabled={isSending}
              onClick={() => {
                void onCancel();
              }}
            >
              终止
            </button>
          ) : (
            <button
              type="button"
              className="composer-action-button"
              onClick={() => {
                void handleSend();
              }}
              disabled={disabled || isSending || !draft.trim()}
              title="Send"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M22 2L11 13" />
                <path d="M22 2L15 22L11 13L2 9L22 2Z" />
              </svg>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
