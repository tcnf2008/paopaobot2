import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type {
  AttachmentAssetSnapshot,
  AttachmentPreviewKind,
  AttachmentSource
} from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout } from "./storageLayout.ts";

type AttachmentStoreOptions = {
  createId: (prefix: string) => string;
  nowIso: () => string;
  storageLayout: StorageLayout;
};

type BaseImportInput = {
  rootPath: string;
  workspaceId: string;
  sessionId: string;
  source: AttachmentSource;
};

function sanitizeFileName(name: string): string {
  const trimmed = name.trim() || "attachment";
  return trimmed.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_");
}

function getExtension(name: string): string | null {
  const ext = path.extname(name).trim().replace(/^\./, "").toLowerCase();
  return ext || null;
}

function inferMimeType(fileName: string, providedMimeType?: string): string {
  if (providedMimeType?.trim()) {
    return providedMimeType.trim().toLowerCase();
  }

  switch (getExtension(fileName)) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "svg":
      return "image/svg+xml";
    case "pdf":
      return "application/pdf";
    case "md":
      return "text/markdown";
    case "txt":
    case "log":
    case "json":
    case "js":
    case "jsx":
    case "ts":
    case "tsx":
    case "py":
    case "html":
    case "css":
    case "yml":
    case "yaml":
    case "xml":
    case "csv":
      return "text/plain";
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
    case "m4a":
      return "audio/mp4";
    case "ogg":
      return "audio/ogg";
    case "doc":
      return "application/msword";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "xls":
      return "application/vnd.ms-excel";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "ppt":
      return "application/vnd.ms-powerpoint";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    default:
      return "application/octet-stream";
  }
}

function inferPreviewKind(mimeType: string, fileName: string): AttachmentPreviewKind {
  if (mimeType.startsWith("image/")) {
    return "image";
  }
  if (mimeType === "application/pdf") {
    return "pdf";
  }
  if (mimeType.startsWith("audio/")) {
    return "audio";
  }
  if (mimeType === "text/markdown" || getExtension(fileName) === "md") {
    return "markdown";
  }
  if (mimeType.startsWith("text/")) {
    return "text";
  }
  if (
    mimeType.includes("wordprocessingml") ||
    mimeType.includes("spreadsheetml") ||
    mimeType.includes("presentationml") ||
    mimeType === "application/msword" ||
    mimeType === "application/vnd.ms-excel" ||
    mimeType === "application/vnd.ms-powerpoint"
  ) {
    return "office";
  }
  if (mimeType === "application/octet-stream") {
    return "binary";
  }
  return "unknown";
}

function buildTextPreview(buffer: Buffer, previewKind: AttachmentPreviewKind): string | null {
  if (!["text", "markdown"].includes(previewKind)) {
    return null;
  }

  return buffer.toString("utf8").slice(0, 8_000);
}

function computeSha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export class AttachmentStore {
  constructor(private readonly options: AttachmentStoreOptions) {}

  importLocalFile(
    input: BaseImportInput & {
      localPath: string;
      originalName?: string;
      mimeType?: string;
    }
  ): AttachmentAssetSnapshot {
    const absolutePath = path.resolve(input.localPath);
    const stats = fs.statSync(absolutePath, { throwIfNoEntry: false });
    if (!stats?.isFile()) {
      throw new Error(`Attachment file not found: ${input.localPath}`);
    }

    const originalName = sanitizeFileName(input.originalName || path.basename(absolutePath));
    const buffer = fs.readFileSync(absolutePath);
    return this.persistBuffer({
      ...input,
      originalName,
      mimeType: input.mimeType,
      buffer
    });
  }

  importInlineData(
    input: BaseImportInput & {
      fileName: string;
      mimeType: string;
      bytesBase64: string;
    }
  ): AttachmentAssetSnapshot {
    const buffer = Buffer.from(input.bytesBase64, "base64");
    return this.persistBuffer({
      ...input,
      originalName: sanitizeFileName(input.fileName),
      mimeType: input.mimeType,
      buffer
    });
  }

  readAttachment(
    rootPath: string,
    sessionId: string,
    assetId: string
  ): AttachmentAssetSnapshot | null {
    const metaPath = this.options.storageLayout.getSessionAttachmentMetaPath(rootPath, sessionId, assetId);
    if (!fs.existsSync(metaPath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(metaPath, "utf8")) as AttachmentAssetSnapshot;
  }

  private persistBuffer(
    input: BaseImportInput & {
      originalName: string;
      buffer: Buffer;
      mimeType?: string;
    }
  ): AttachmentAssetSnapshot {
    const assetId = this.options.createId("asset");
    const mimeType = inferMimeType(input.originalName, input.mimeType);
    const previewKind = inferPreviewKind(mimeType, input.originalName);
    const safeName = sanitizeFileName(input.originalName);
    const storagePath = this.options.storageLayout.getSessionAttachmentFilePath(
      input.rootPath,
      input.sessionId,
      assetId,
      safeName
    );
    this.options.storageLayout.ensureDir(storagePath);
    fs.writeFileSync(storagePath, input.buffer);

    const snapshot: AttachmentAssetSnapshot = {
      assetId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      name: safeName,
      originalName: input.originalName,
      attachmentType: "local_file",
      attachmentUri: storagePath,
      mimeType,
      extension: getExtension(safeName),
      sizeBytes: input.buffer.byteLength,
      sha256: computeSha256(input.buffer),
      source: input.source,
      previewKind,
      storagePath,
      textPreview: buildTextPreview(input.buffer, previewKind),
      createdAt: this.options.nowIso()
    };

    writeJsonAtomic(
      this.options.storageLayout.getSessionAttachmentMetaPath(input.rootPath, input.sessionId, assetId),
      snapshot
    );

    return snapshot;
  }
}
