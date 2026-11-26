import React, { useEffect, useMemo, useRef, useState } from "react";
import { RichTextComposerInput } from "./RichTextComposerInput";
import { isImeKeyboardEvent } from "./imeHandling";
import type { AttachmentAssetSnapshot, PendingAttachmentInput } from "@paopao/shared";

type PendingComposerAttachment = {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sourceLabel: string;
  upload: PendingAttachmentInput;
  previewUrl?: string;
};

interface ComposerProps {
  workspaceId: string | null;
  sessionId: string | null;
  disabled: boolean;
  canCancel?: boolean;
  modelSelector?: React.ReactNode;
  onSend: (draft: string, attachments: PendingAttachmentInput[]) => Promise<void>;
  onCancel?: () => Promise<void>;
  onSlashAction?: (commandId: string) => void;
}

function createComposerAttachmentId(): string {
  return `pending_${Math.random().toString(36).slice(2, 10)}`;
}

function toAttachmentPreviewUrl(storagePath: string): string {
  return `paopao-attachment://attachment?path=${encodeURIComponent(storagePath)}`;
}

export function toPendingAttachmentFromAsset(att: AttachmentAssetSnapshot): PendingComposerAttachment {
  const isImage =
    att.previewKind === "image" ||
    att.mimeType?.startsWith("image/") ||
    /\.(png|jpe?g|gif|webp)$/i.test(att.name || att.originalName || "");
  const previewUrl =
    isImage && att.storagePath ? toAttachmentPreviewUrl(att.storagePath) : undefined;

  return {
    id: createComposerAttachmentId(),
    name: att.originalName || att.name || "attachment",
    mimeType: att.mimeType || "application/octet-stream",
    sizeBytes: att.sizeBytes || 0,
    sourceLabel: isImage ? "图片" : "附件",
    upload: {
      kind: "local_file",
      localPath: att.storagePath,
      originalName: att.originalName || att.name,
      mimeType: att.mimeType
    },
    previewUrl
  };
}

function escapeTextToHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, "<br>");
}

function moveCursorToEnd(element: HTMLElement): void {
  element.focus();
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const commaIndex = result.indexOf(",");
      resolve(commaIndex >= 0 ? result.slice(commaIndex + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file as base64"));
    reader.readAsDataURL(file);
  });
}

function getElectronFilePath(file: File): string | null {
  const fileWithPath = file as File & { path?: string };
  return typeof fileWithPath.path === "string" && fileWithPath.path.trim()
    ? fileWithPath.path
    : null;
}

async function toPendingAttachment(file: File, sourceLabel: string): Promise<PendingComposerAttachment> {
  const isImage =
    (file.type?.startsWith("image/") && !file.type.includes("svg")) ||
    /\.(png|jpe?g|gif|webp)$/i.test(file.name);
  let previewUrl: string | undefined;
  if (isImage) {
    try {
      previewUrl = URL.createObjectURL(file);
    } catch {
      // ignore
    }
  }

  const localPath = getElectronFilePath(file);
  if (localPath) {
    return {
      id: createComposerAttachmentId(),
      name: file.name,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
      sourceLabel,
      upload: {
        kind: "local_file",
        localPath,
        originalName: file.name,
        mimeType: file.type || "application/octet-stream"
      },
      previewUrl
    };
  }

  const bytesBase64 = await readFileAsBase64(file);
  return {
    id: createComposerAttachmentId(),
    name: file.name || "pasted-image.png",
    mimeType: file.type || "application/octet-stream",
    sizeBytes: file.size,
    sourceLabel,
    upload: {
      kind: "inline_data",
      fileName: file.name || "pasted-image.png",
      mimeType: file.type || "application/octet-stream",
      bytesBase64
    },
    previewUrl
  };
}

function formatAttachmentSize(sizeBytes: number): string {
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }
  if (sizeBytes < 1024 * 1024) {
    return `${(sizeBytes / 1024).toFixed(1)} KB`;
  }
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseHtmlToText(html: string): string {
  const temp = document.createElement("div");
  temp.innerHTML = html;

  const pills = temp.querySelectorAll(".composer-mention-pill");
  pills.forEach((pill) => {
    const el = pill as HTMLElement;
    const type = el.dataset.mentionType;
    const value = el.dataset.mentionValue;
    if (type && value) {
      el.replaceWith(`@${type}:${value}`);
    } else {
      el.replaceWith(el.textContent || "");
    }
  });

  // Now temp has only text and generic HTML nodes
  // Extract text while preserving simple newlines from divs and brs
  let text = "";
  for (const node of Array.from(temp.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent || "";
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement;
      if (el.nodeName === "DIV" || el.nodeName === "BR" || el.nodeName === "P") {
        text += "\n" + (el.innerText || el.textContent || "");
      } else {
        text += el.innerText || el.textContent || "";
      }
    }
  }
  return text.trim();
}

export function Composer({
  workspaceId,
  sessionId,
  disabled,
  canCancel = false,
  modelSelector,
  onSend,
  onCancel,
  onSlashAction
}: ComposerProps) {
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [attachmentsBySession, setAttachmentsBySession] = useState<Record<string, PendingComposerAttachment[]>>({});
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const draft = sessionId ? draftsBySession[sessionId] ?? "" : "";
  const attachments = sessionId ? attachmentsBySession[sessionId] ?? [] : [];

  useEffect(() => {
    if (!sessionId || disabled) {
      return;
    }

    editorRef.current?.focus();
  }, [disabled, sessionId]);

  useEffect(() => {
    const handlePrefill = (event: Event) => {
      const customEvent = event as CustomEvent<{
        text?: string;
        attachments?: AttachmentAssetSnapshot[];
      }>;
      const detail = customEvent.detail;
      if (!detail) {
        return;
      }

      if (typeof detail.text === "string") {
        if (editorRef.current) {
          editorRef.current.innerText = detail.text;
          setDraft(editorRef.current.innerHTML);
          moveCursorToEnd(editorRef.current);
        } else {
          setDraft(escapeTextToHtml(detail.text));
        }
      }

      if (Array.isArray(detail.attachments)) {
        const nextAttachments = detail.attachments
          .filter((att) => Boolean(att && att.storagePath))
          .map(toPendingAttachmentFromAsset);
        setAttachments(nextAttachments);
      }
    };
    window.addEventListener("paopao:fill-composer", handlePrefill);
    return () => window.removeEventListener("paopao:fill-composer", handlePrefill);
  }, [sessionId]);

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

  function setAttachments(
    nextAttachments:
      | PendingComposerAttachment[]
      | ((previous: PendingComposerAttachment[]) => PendingComposerAttachment[])
  ): void {
    if (!sessionId) {
      return;
    }

    setAttachmentsBySession((current) => {
      const previous = current[sessionId] ?? [];
      const resolved =
        typeof nextAttachments === "function" ? nextAttachments(previous) : nextAttachments;

      for (const item of previous) {
        if (!resolved.some((r) => r.id === item.id) && item.previewUrl?.startsWith("blob:")) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }

      if (resolved.length === 0) {
        const { [sessionId]: _removed, ...rest } = current;
        return rest;
      }

      return {
        ...current,
        [sessionId]: resolved
      };
    });
  }

  async function appendFiles(files: File[], sourceLabel: string): Promise<void> {
    if (!sessionId || files.length === 0) {
      return;
    }

    const pending = await Promise.all(files.map((file) => toPendingAttachment(file, sourceLabel)));
    setAttachments((current) => [...current, ...pending]);
  }

  const parsedDraftText = useMemo(() => parseHtmlToText(draft), [draft]);

  const canSend = useMemo(
    () => !disabled && !isSending && (parsedDraftText.length > 0 || attachments.length > 0),
    [attachments.length, disabled, isSending, parsedDraftText]
  );

  const handleSend = async () => {
    if (!canSend) {
      return;
    }

    setIsSending(true);
    try {
      await onSend(
        parsedDraftText,
        attachments.map((attachment) => attachment.upload)
      );
      setDraft("");
      for (const attachment of attachments) {
        if (attachment.previewUrl && attachment.previewUrl.startsWith("blob:")) {
          URL.revokeObjectURL(attachment.previewUrl);
        }
      }
      setAttachments([]);
    } catch {
      // Preserve draft and attachments when send fails; error toast is handled by store.
    } finally {
      setIsSending(false);
      editorRef.current?.focus();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeKeyboardEvent(e)) {
      return;
    }
    if (e.defaultPrevented) {
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLDivElement>) => {
    const files = Array.from(e.clipboardData.items)
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((item): item is File => Boolean(item));

    if (files.length > 0) {
      e.preventDefault();
      await appendFiles(files, "粘贴");
      return;
    }

    const plainText = e.clipboardData.getData("text/plain");
    if (plainText) {
      e.preventDefault();
      const inserted = document.execCommand("insertText", false, plainText);
      if (!inserted && editorRef.current) {
        const selection = window.getSelection();
        if (selection && selection.rangeCount > 0) {
          const range = selection.getRangeAt(0);
          range.deleteContents();
          const textNode = document.createTextNode(plainText);
          range.insertNode(textNode);
          range.setStartAfter(textNode);
          range.collapse(true);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        setDraft(editorRef.current.innerHTML);
      }
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFiles(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) {
      void appendFiles(files, "拖拽");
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
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="composer-file-input"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          if (files.length > 0) {
            void appendFiles(files, "选择");
          }
          event.target.value = "";
        }}
      />

      {attachments.length > 0 ? (
        <div className="composer-attachments">
          {attachments.map((attachment) => (
            <div key={attachment.id} className="composer-attachment-chip">
              {attachment.previewUrl ? (
                <img
                  src={attachment.previewUrl}
                  alt={attachment.name}
                  className="composer-attachment-chip-thumb"
                />
              ) : null}
              <div className="composer-attachment-chip-main">
                <span className="composer-attachment-chip-name">{attachment.name}</span>
                <span className="composer-attachment-chip-meta">
                  {attachment.sourceLabel} · {formatAttachmentSize(attachment.sizeBytes)}
                </span>
              </div>
              <button
                type="button"
                className="composer-attachment-chip-remove"
                onClick={() => {
                  if (attachment.previewUrl && attachment.previewUrl.startsWith("blob:")) {
                    URL.revokeObjectURL(attachment.previewUrl);
                  }
                  setAttachments((current) => current.filter((item) => item.id !== attachment.id));
                }}
                disabled={disabled || isSending}
                title="移除附件"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <RichTextComposerInput
        ref={editorRef}
        workspaceId={workspaceId ?? ""}
        placeholder="描述一个目标，Enter 发送，Shift+Enter 换行，可选择/拖拽文件，支持粘贴图片，键入 @ 引用文件或技能"
        value={draft}
        onChange={(value) => setDraft(value)}
        onKeyDown={handleKeyDown}
        onPaste={(event) => {
          void handlePaste(event);
        }}
        onSlashAction={onSlashAction}
        disabled={disabled || isSending || !workspaceId}
      />
      <div className="composer-footer">
        <div className="composer-hint-row">
          {modelSelector}
          <span className="composer-hint">
            {sessionId && (draft || attachments.length > 0)
              ? "草稿和待发送附件会跟随当前会话保留"
              : "Enter 发送，Shift+Enter 换行，可拖拽文件或粘贴图片"}
          </span>
          {isDraggingFiles ? <span className="composer-drop-indicator">释放以上传附件</span> : null}
        </div>
        <div className="composer-actions">
          <button
            type="button"
            className="composer-action-button composer-action-button-attach"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled || isSending}
              title="选择附件"
          >
            ＋
          </button>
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
              disabled={!canSend}
              title="发送"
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
