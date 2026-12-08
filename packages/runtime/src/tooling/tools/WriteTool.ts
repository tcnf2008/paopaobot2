import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { TranscriptMessageSnapshot } from "@paopao/shared";
import { buildTool } from "../buildTool.ts";
import {
  buildFileChangeDisplay,
  buildUnifiedDiffText,
  formatFileChangeSummary
} from "../fileChangeDisplay.ts";
import {
  coerceOptionalBoolean,
  coerceRequiredString,
  ensurePathInsideWorkspace,
  findLatestReadSnapshot,
  truncatePreview
} from "../common.ts";

type WriteToolInput = {
  file_path: string;
  content: string;
  create_directories?: boolean;
};

type ReadProgress = {
  numLines: number;
  totalLines: number;
  startLine: number;
  readMode: "full_file" | "partial_preview" | "unknown";
};

function findLatestFullRead(
  messages: TranscriptMessageSnapshot[] | undefined,
  filePath: string
) {
  return findLatestReadSnapshot(messages, filePath, (_fileRecord, fields) =>
    fields.isFullFile ||
    (fields.startLine === 0 &&
      Number.isFinite(fields.numLines) &&
      Number.isFinite(fields.totalLines) &&
      fields.numLines === fields.totalLines)
  );
}

function findLatestRead(
  messages: TranscriptMessageSnapshot[] | undefined,
  filePath: string
): ReadProgress | null {
  const snapshot = findLatestReadSnapshot(messages, filePath);
  if (!snapshot) {
    return null;
  }
  return {
    numLines: snapshot.numLines,
    totalLines: snapshot.totalLines,
    startLine: snapshot.startLine,
    readMode: snapshot.readMode
  };
}

function formatReadProgress(readProgress: ReadProgress | null): string {
  if (!readProgress) {
    return "No previous Read result for this file was found in the current session.";
  }

  const modeText = readProgress.readMode === "unknown" ? "unknown mode" : readProgress.readMode;
  return `Last Read covered ${readProgress.numLines}/${readProgress.totalLines} lines starting at line ${readProgress.startLine} (${modeText}).`;
}

export const WriteTool = buildTool({
  name: "Write",
  description: `Write a complete file inside the workspace or current session directories.

Usage:
- Use Write when you need to create a new file, or when you intentionally want to replace the full contents of an existing file.
- file_path must be an absolute path inside the workspace, or inside the current session's allowed runtime directories.
- content must be the complete final contents of the file.
- Parent directories will be created automatically if they do not exist.
- For large outputs, do not send one huge Write payload by default. Write a small valid skeleton first, then use Edit to add the remaining content in smaller steps.
- If a previous Write failed because the arguments were truncated or incomplete, retry with a smaller complete payload instead of resending the same oversized content.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: {
        type: "string",
        description: "workspace 内目标文件的绝对路径。"
      },
      content: {
        type: "string",
        description: "文件最终的完整内容。"
      },
      create_directories: {
        type: "boolean",
        description: "可选。系统默认会自动递归创建缺失的父目录。"
      }
    },
    required: ["file_path", "content"]
  },
  maxResultSizeChars: 20_000,
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input, context): WriteToolInput {
    return {
      file_path: ensurePathInsideWorkspace(
        context.workspaceRoot,
        coerceRequiredString(input.file_path, "file_path"),
        context.accessPermission,
        { allowedRoots: context.allowedRoots }
      ),
      content: typeof input.content === "string" ? input.content : "",
      create_directories: coerceOptionalBoolean(input.create_directories, "create_directories")
    };
  },
  validateInput(input, context) {
    if (!fs.existsSync(input.file_path)) {
      return { result: true };
    }

    const latestFullRead = findLatestFullRead(context.transcriptMessages, input.file_path);
    if (latestFullRead) {
      if (latestFullRead.contentSha) {
        const currentContent = fs.readFileSync(input.file_path, "utf8");
        const currentSha = createHash("sha1").update(currentContent, "utf8").digest("hex");
        if (currentSha !== latestFullRead.contentSha) {
          return {
            result: false,
            message: "File has been modified on disk since it was last read. Read it again before overwriting with Write.",
            code: "file_modified_since_read",
            llmContent: {
              file_path: input.file_path,
              file_modified_since_read: true
            }
          };
        }
      }
      return { result: true };
    }

    const latestRead = findLatestRead(context.transcriptMessages, input.file_path);
    return {
      result: false,
      message:
        "File already exists and has not been fully read in this session. " +
        "Read it before overwriting it with Write. " +
        formatReadProgress(latestRead),
      code: "write_requires_full_read",
      llmContent: {
        file_path: input.file_path,
        requires_full_read: true,
        last_read: latestRead
      }
    };
  },
  getInputSummary(input): string {
    return path.relative(process.cwd(), input.file_path) || input.file_path;
  },
  getStepTitle(input): string {
    return `Write file ${path.basename(input.file_path)}`;
  },
  async execute(input, context) {
    const fileExists = fs.existsSync(input.file_path);
    const previousContent = fileExists ? fs.readFileSync(input.file_path, "utf8") : "";

    // 默认自动递归创建缺失的父目录
    const parentDir = path.dirname(input.file_path);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    const tmpPath = `${input.file_path}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, input.content, "utf8");
    fs.renameSync(tmpPath, input.file_path);
    const nextContentSha = createHash("sha1").update(input.content, "utf8").digest("hex");
    const display = buildFileChangeDisplay({
      workspaceRoot: context.workspaceRoot,
      filePath: input.file_path,
      oldContent: previousContent,
      newContent: input.content,
      action: fileExists ? "edited" : "created"
    });

    return {
      rawOutputText: buildUnifiedDiffText(display),
      preview: truncatePreview(formatFileChangeSummary(display)),
      mimeType: "text/plain",
      display,
      artifactKind: "diff" as const,
      llmContent: {
        file_path: input.file_path,
        content_sha: nextContentSha,
        summary: formatFileChangeSummary(display),
        created: fileExists ? false : true,
        bytes_written: Buffer.byteLength(input.content, "utf8"),
        content_preview: truncatePreview(input.content, 1000)
      }
    };
  }
});
