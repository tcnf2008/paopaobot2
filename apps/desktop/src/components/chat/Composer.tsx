import React, { useState } from "react";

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

  return (
    <div className="composer">
      <textarea
        placeholder="Describe a goal for the assistant..."
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        disabled={disabled}
      />
      <button
        className="primary-button"
        onClick={() => {
          void handleSend();
        }}
        disabled={disabled || !draft.trim()}
      >
        Send
      </button>
    </div>
  );
}
