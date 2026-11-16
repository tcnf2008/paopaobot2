import React, { useEffect, useRef, useState } from "react";
import { MentionMenu, MentionItem } from "./MentionMenu";
import { isImeKeyboardEvent } from "./imeHandling";

interface RichTextComposerInputProps {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  onPaste?: (e: React.ClipboardEvent<HTMLDivElement>) => void;
  disabled?: boolean;
  placeholder?: string;
  workspaceId: string;
}

export const RichTextComposerInput = React.forwardRef<HTMLDivElement, RichTextComposerInputProps>(({
  value,
  onChange,
  onKeyDown,
  onPaste,
  disabled,
  placeholder,
  workspaceId
}, ref) => {
  const internalRef = useRef<HTMLDivElement>(null);
  // Merge refs
  const editorRef = (ref as any) || internalRef;
  const isComposingRef = useRef(false);
  const lastCompositionEndTimeRef = useRef(0);
  const [mentionState, setMentionState] = useState<{
    active: boolean;
    query: string;
    node: Node | null;
    offset: number;
    top: number;
    left: number;
  }>({
    active: false,
    query: "",
    node: null,
    offset: 0,
    top: 0,
    left: 0
  });

  // Sync value to innerHTML when changed from outside (e.g. cleared)
  useEffect(() => {
    if (editorRef.current && value === "") {
      editorRef.current.innerHTML = "";
    }
  }, [value]);

  const handleInput = () => {
    if (!editorRef.current) return;
    onChange(editorRef.current.innerHTML);

    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;

    const range = selection.getRangeAt(0);
    const node = range.startContainer;
    
    // Check if we are inside a text node
    if (node.nodeType === Node.TEXT_NODE) {
      const textUntilCursor = node.textContent?.slice(0, range.startOffset) || "";
      const match = textUntilCursor.match(/@([^\s]*)$/);

      if (match) {
        const rect = range.getBoundingClientRect();
        // Fallback for editor rect
        const editorRect = editorRef.current.getBoundingClientRect();
        setMentionState({
          active: true,
          query: match[1],
          node,
          offset: range.startOffset - match[0].length,
          top: rect.top - editorRect.top,
          left: rect.left - editorRect.left
        });
      } else {
        closeMention();
      }
    } else {
      closeMention();
    }
  };

  const closeMention = () => {
    setMentionState((prev) => ({ ...prev, active: false }));
  };

  const insertMention = (item: MentionItem) => {
    const { node, offset } = mentionState;
    if (!node || !editorRef.current) return;

    const selection = window.getSelection();
    if (!selection) return;

    const textContent = node.textContent || "";
    const queryLen = mentionState.query.length;

    if (item.type === "folder") {
      // Just autocomplete the text after @
      const newText = textContent.slice(0, offset + 1) + item.value + "/"; // offset + 1 is after '@'
      node.textContent = newText + textContent.slice(offset + 1 + queryLen);

      // Move cursor to the end of the newly inserted folder path
      const range = document.createRange();
      range.setStart(node, offset + 1 + item.value.length + 1); // +1 for trailing slash
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);

      closeMention();
      onChange(editorRef.current.innerHTML);
      
      // Trigger input again to show next level
      setTimeout(() => {
        handleInput();
      }, 0);
      return;
    }

    // Remove the "@query" text for files/skills
    node.textContent = textContent.slice(0, offset) + textContent.slice(offset + 1 + queryLen);

    // Create the capsule element
    const pill = document.createElement("span");
    pill.contentEditable = "false";
    pill.className = "composer-mention-pill";
    // We store the actual value in a data attribute
    pill.dataset.mentionType = item.type;
    pill.dataset.mentionValue = item.value;
    pill.textContent = `@${item.label}`;

    const range = document.createRange();
    range.setStart(node, offset);
    range.insertNode(pill);

    // Insert a space after the pill for typing
    const spaceNode = document.createTextNode("\u00A0");
    pill.after(spaceNode);

    // Move cursor after the space
    range.setStartAfter(spaceNode);
    range.setEndAfter(spaceNode);
    selection.removeAllRanges();
    selection.addRange(range);

    closeMention();
    onChange(editorRef.current.innerHTML);
  };

  const handleCompositionStart = () => {
    isComposingRef.current = true;
  };

  const handleCompositionEnd = () => {
    isComposingRef.current = false;
    lastCompositionEndTimeRef.current = Date.now();
    // 拼音输入结束（无论是上屏汉字还是按回车上屏英文单词），强制同步一次内容，确保 draft 与 DOM 一致
    handleInput();
  };

  const handleKeyDownInternal = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // 拦截拼音输入法合成中按键，以及确认英文/选词上屏伴随派发的 Enter 键
    if (
      isImeKeyboardEvent(e, {
        isComposing: isComposingRef.current,
        lastCompositionEndTime: lastCompositionEndTimeRef.current
      })
    ) {
      return;
    }

    if (mentionState.active) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMention();
        return;
      }
      // Up, Down, Enter are handled by the MentionMenu component if we propagate it, 
      // but to intercept we might need a ref to it.
      // We will let MentionMenu handle its own global keyboard events or pass them.
      // But actually it's easier to catch them here and pass to MentionMenu.
    }

    // Handle backspace for capsules
    if (e.key === "Backspace") {
      const selection = window.getSelection();
      if (selection && selection.isCollapsed && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0);
        if (range.startOffset === 0) {
          // Check if previous sibling is a pill
          const prevSibling = range.startContainer.previousSibling;
          if (prevSibling && prevSibling.nodeType === Node.ELEMENT_NODE && (prevSibling as HTMLElement).classList.contains("composer-mention-pill")) {
            e.preventDefault();
            prevSibling.remove();
            onChange(editorRef.current!.innerHTML);
            return;
          }
        }
      }
    }

    if (onKeyDown) {
      onKeyDown(e);
    }
  };

  return (
    <div style={{ position: "relative", width: "100%" }}>
      <div
        ref={editorRef}
        contentEditable={!disabled}
        className="composer-rich-input"
        data-placeholder={placeholder}
        onInput={handleInput}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onKeyDown={handleKeyDownInternal}
        onPaste={onPaste}
        style={{
          minHeight: "40px",
          maxHeight: "300px",
          overflowY: "auto",
          padding: "8px 12px",
          outline: "none",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word"
        }}
        suppressContentEditableWarning
      />
      {mentionState.active && (
        <MentionMenu
          workspaceId={workspaceId}
          query={mentionState.query}
          onSelect={insertMention}
          onClose={closeMention}
          position={{ top: mentionState.top, left: mentionState.left }}
          isImeActive={() =>
            isImeKeyboardEvent(
              { key: "Enter" },
              {
                isComposing: isComposingRef.current,
                lastCompositionEndTime: lastCompositionEndTimeRef.current
              }
            )
          }
        />
      )}
    </div>
  );
});
