import React, { useState } from "react";
import TextareaAutosize from "react-textarea-autosize";

interface ComposerProps {
  disabled: boolean;
  canCancel?: boolean;
  onSend: (draft: string) => Promise<void>;
  onCancel?: () => Promise<void>;
}

export function Composer({ disabled, canCancel = false, onSend, onCancel }: ComposerProps) {
  const [draft, setDraft] = useState("");

  const handleSend = async () => {
    if (disabled || !draft.trim()) {
      return;
    }
    await onSend(draft);
    setDraft("");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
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
  };

  return (
    <div className="composer" onDrop={handleDrop} onDragOver={handleDragOver}>
      <TextareaAutosize
        minRows={1}
        maxRows={10}
        placeholder="Describe a goal for the assistant... (Drag files here)"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        disabled={disabled}
      />
      <div className="composer-actions">
        {canCancel && onCancel ? (
          <button
            type="button"
            className="composer-action-button composer-action-button-stop"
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
            disabled={disabled || !draft.trim()}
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
  );
}
