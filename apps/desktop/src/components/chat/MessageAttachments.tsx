import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { AttachmentAssetSnapshot } from "@paopao/shared";
import { MessageContent } from "./MessageContent";

function toAttachmentPreviewUrl(storagePath: string): string {
  return `paopao-attachment://attachment?path=${encodeURIComponent(storagePath)}`;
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

export function MessageAttachments({
  attachments,
  onOpen,
  onSave
}: {
  attachments: AttachmentAssetSnapshot[];
  onOpen: (assetId: string) => void;
  onSave: (assetId: string) => void;
}) {
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentAssetSnapshot | null>(null);

  useEffect(() => {
    if (!previewAttachment) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPreviewAttachment(null);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [previewAttachment]);

  useEffect(() => {
    if (!previewAttachment) {
      return;
    }

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [previewAttachment]);

  if (attachments.length === 0) {
    return null;
  }

  return (
    <>
      <div className="message-attachments">
        {attachments.map((attachment) => {
          const fileUrl = toAttachmentPreviewUrl(attachment.storagePath);
          return (
            <div key={attachment.assetId} className="message-attachment-card">
              <div className="message-attachment-header">
                <div className="message-attachment-title-block">
                  <div className="message-attachment-name">{attachment.name}</div>
                  <div className="message-attachment-meta">
                    {attachment.mimeType} · {formatAttachmentSize(attachment.sizeBytes)}
                  </div>
                </div>
                <div className="message-attachment-actions">
                  <button type="button" className="mini-link-button" onClick={() => onOpen(attachment.assetId)}>
                    打开
                  </button>
                  <button type="button" className="mini-link-button" onClick={() => onSave(attachment.assetId)}>
                    下载
                  </button>
                </div>
              </div>

              {attachment.previewKind === "image" ? (
                <button
                  type="button"
                  className="message-attachment-image-button"
                  onClick={() => setPreviewAttachment(attachment)}
                  aria-label={`Preview ${attachment.name}`}
                >
                  <img className="message-attachment-image" src={fileUrl} alt={attachment.name} />
                </button>
              ) : null}

              {attachment.previewKind === "pdf" ? (
                <iframe className="message-attachment-pdf" src={fileUrl} title={attachment.name} />
              ) : null}

              {attachment.previewKind === "audio" ? (
                <audio className="message-attachment-audio" controls src={fileUrl}>
                  <track kind="captions" />
                </audio>
              ) : null}

              {(attachment.previewKind === "markdown" || attachment.previewKind === "text") &&
              attachment.textPreview ? (
                <div className="message-attachment-text">
                  <MessageContent content={attachment.textPreview} />
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {previewAttachment
        ? createPortal(
            <div
              className="attachment-preview-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={`Preview ${previewAttachment.name}`}
              onClick={() => setPreviewAttachment(null)}
            >
              <div className="attachment-preview-content" onClick={(event) => event.stopPropagation()}>
                <div className="attachment-preview-header">
                  <div className="attachment-preview-title-block">
                    <div className="attachment-preview-name">{previewAttachment.name}</div>
                    <div className="attachment-preview-meta">
                      {previewAttachment.mimeType} · {formatAttachmentSize(previewAttachment.sizeBytes)}
                    </div>
                  </div>
                  <div className="attachment-preview-actions">
                    <button
                      type="button"
                      className="mini-link-button"
                      onClick={() => onOpen(previewAttachment.assetId)}
                    >
                      打开
                    </button>
                    <button
                      type="button"
                      className="mini-link-button"
                      onClick={() => onSave(previewAttachment.assetId)}
                    >
                      下载
                    </button>
                    <button
                      type="button"
                      className="mini-link-button"
                      onClick={() => setPreviewAttachment(null)}
                    >
                      关闭
                    </button>
                  </div>
                </div>
                <img
                  className="attachment-preview-image"
                  src={toAttachmentPreviewUrl(previewAttachment.storagePath)}
                  alt={previewAttachment.name}
                />
              </div>
            </div>,
            document.body
          )
        : null}
    </>
  );
}
