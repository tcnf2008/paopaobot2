import React from "react";
import type { AttachmentAssetSnapshot } from "@paopao/shared";
import { MessageContent } from "./MessageContent";

function toFileUrl(storagePath: string): string {
  const normalized = storagePath.replace(/\\/g, "/");
  return encodeURI(`file:///${normalized.replace(/^\/+/, "")}`);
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
  if (attachments.length === 0) {
    return null;
  }

  return (
    <div className="message-attachments">
      {attachments.map((attachment) => {
        const fileUrl = toFileUrl(attachment.storagePath);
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
              <img className="message-attachment-image" src={fileUrl} alt={attachment.name} />
            ) : null}

            {attachment.previewKind === "pdf" ? (
              <iframe className="message-attachment-pdf" src={fileUrl} title={attachment.name} />
            ) : null}

            {attachment.previewKind === "audio" ? (
              <audio className="message-attachment-audio" controls src={fileUrl}>
                <track kind="captions" />
              </audio>
            ) : null}

            {(attachment.previewKind === "markdown" || attachment.previewKind === "text") && attachment.textPreview ? (
              <div className="message-attachment-text">
                <MessageContent content={attachment.textPreview} />
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
