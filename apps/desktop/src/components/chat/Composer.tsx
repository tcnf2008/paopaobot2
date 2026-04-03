import React, { useState } from "react";
import TextareaAutosize from "react-textarea-autosize";

interface ComposerProps {
  disabled: boolean;
  onSend: (draft: string) => Promise<void>;
}

export function Composer({ disabled, onSend }: ComposerProps) {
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
      <button
        className="primary-button"
        onClick={() => {
          void handleSend();
        }}
        disabled={disabled || !draft.trim()}
      >
        {disabled ? "Processing..." : "Send"}
      </button>
    </div>
  );
}
