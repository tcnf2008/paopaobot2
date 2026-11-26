import React, { useCallback, useEffect, useRef, useState } from "react";
import { MentionMenu, MentionItem } from "./MentionMenu";
import { SlashMenu, SlashCommandItem } from "./SlashMenu";
import { isImeKeyboardEvent } from "./imeHandling";

interface RichTextComposerInputProps {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  onPaste?: (e: React.ClipboardEvent<HTMLDivElement>) => void;
  onSlashAction?: (commandId: string) => void;
  disabled?: boolean;
  placeholder?: string;
  workspaceId: string;
}

export const RichTextComposerInput = React.forwardRef<HTMLDivElement, RichTextComposerInputProps>(({
  value,
  onChange,
  onKeyDown,
  onPaste,
  onSlashAction,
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

  const [slashState, setSlashState] = useState<{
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

  // Sync external value changes (session switch, clear, prefill) into contentEditable DOM
  useEffect(() => {
    if (!editorRef.current) {
      return;
    }
    if (editorRef.current.innerHTML !== value) {
      editorRef.current.innerHTML = value;
      setMentionState((prev) => (prev.active ? { ...prev, active: false } : prev));
      setSlashState((prev) => (prev.active ? { ...prev, active: false } : prev));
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
      const matchAt = textUntilCursor.match(/(?:^|\s)@([^\s]*)$/);
      const matchSlash = textUntilCursor.match(/(?:^|\s)\/([a-zA-Z0-9_-]*)$/);

      if (matchAt) {
        closeSlash();
        const rect = range.getBoundingClientRect();
        const editorRect = editorRef.current.getBoundingClientRect();
        const atOffset = range.startOffset - matchAt[1].length - 1;
        setMentionState({
          active: true,
          query: matchAt[1],
          node,
          offset: atOffset,
          top: rect.top - editorRect.top,
          left: rect.left - editorRect.left
        });
      } else if (matchSlash) {
        closeMention();
        const rect = range.getBoundingClientRect();
        const editorRect = editorRef.current.getBoundingClientRect();
        const slashWord = matchSlash[1];
        const slashOffset = range.startOffset - slashWord.length - 1;
        setSlashState({
          active: true,
          query: slashWord,
          node,
          offset: slashOffset,
          top: rect.top - editorRect.top,
          left: rect.left - editorRect.left
        });
      } else {
        closeMention();
        closeSlash();
      }
    } else {
      closeMention();
      closeSlash();
    }
  };

  const closeMention = useCallback(() => {
    setMentionState((prev) => (prev.active ? { ...prev, active: false } : prev));
  }, []);

  const closeSlash = useCallback(() => {
    setSlashState((prev) => (prev.active ? { ...prev, active: false } : prev));
  }, []);

  const insertSlash = (item: SlashCommandItem) => {
    const { node, offset } = slashState;
    if (!node || !editorRef.current) return;

    const selection = window.getSelection();
    if (!selection) return;

    const textContent = node.textContent || "";
    const queryLen = slashState.query.length + 1; // +1 for the '/' character

    if (onSlashAction && (item.id === "clear" || item.id === "help")) {
      node.textContent = textContent.slice(0, offset) + textContent.slice(offset + queryLen);
      closeSlash();
      onChange(editorRef.current.innerHTML);
      onSlashAction(item.id);
      return;
    }

    // Replace "/query" with command text followed by a space
    const insertText = `${item.command} `;
    node.textContent = textContent.slice(0, offset) + insertText + textContent.slice(offset + queryLen);

    const range = document.createRange();
    range.setStart(node, offset + insertText.length);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);

    closeSlash();
    onChange(editorRef.current.innerHTML);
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

    if (mentionState.active || slashState.active) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMention();
        closeSlash();
        return;
      }
      if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }

    if (e.defaultPrevented) {
      return;
    }

    // Handle backspace for capsules
    if (e.key === "Backspace") {
      const selection = window.getSelection();
      if (selection && selection.isCollapsed && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0);
        let nodeToDelete: ChildNode | null = null;
        if (range.startContainer === editorRef.current && range.startOffset > 0) {
          nodeToDelete = editorRef.current.childNodes[range.startOffset - 1] ?? null;
        } else if (range.startOffset === 0 && range.startContainer.previousSibling) {
          nodeToDelete = range.startContainer.previousSibling;
        }
        if (
          nodeToDelete &&
          nodeToDelete.nodeType === Node.ELEMENT_NODE &&
          (nodeToDelete as HTMLElement).classList.contains("composer-mention-pill")
        ) {
          e.preventDefault();
          nodeToDelete.remove();
          onChange(editorRef.current!.innerHTML);
          return;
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
      {slashState.active && (
        <SlashMenu
          query={slashState.query}
          onSelect={insertSlash}
          onClose={closeSlash}
          position={{ top: slashState.top, left: slashState.left }}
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
