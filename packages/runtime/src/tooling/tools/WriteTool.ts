import fs from "node:fs";
import path from "node:path";
import { getTranscriptMessageMetadata, getTranscriptToolName } from "@paopao/shared";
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
  truncatePreview
} from "../common.ts";

type WriteToolInput = {
  file_path: string;
  content: string;
  create_directories?: boolean;
};

type ReadFilePayload = {
  file_path?: unknown;
  start_line?: unknown;
  num_lines?: unknown;
  total_lines?: unknown;
  read_mode?: unknown;
  is_full_file?: unknown;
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
): boolean {
  if (!messages) {
    return false;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.kind !== "tool_result" ||
      getTranscriptToolName(message) !== "Read"
    ) {
      continue;
    }

    const llmContent =
      getTranscriptMessageMetadata(message)?.llmContent &&
      typeof getTranscriptMessageMetadata(message)?.llmContent === "object"
        ? (getTranscriptMessageMetadata(message)?.llmContent as Record<string, unknown>)
        : null;
    const readFile = llmContent?.file;
    if (!readFile || typeof readFile !== "object") {
      continue;
    }

    const fileRecord = readFile as ReadFilePayload;
    if (fileRecord.file_path !== filePath) {
      continue;
    }

    const startLine =
      typeof fileRecord.start_line === "number"
        ? fileRecord.start_line
        : Number(fileRecord.start_line);
    const numLines =
      typeof fileRecord.num_lines === "number"
        ? fileRecord.num_lines
        : Number(fileRecord.num_lines);
    const totalLines =
      typeof fileRecord.total_lines === "number"
        ? fileRecord.total_lines
        : Number(fileRecord.total_lines);

    if (fileRecord.is_full_file === true || fileRecord.read_mode === "full_file") {
      return true;
    }

    if (
      startLine === 0 &&
      Number.isFinite(numLines) &&
      Number.isFinite(totalLines) &&
      numLines === totalLines
    ) {
      return true;
    }
  }

  return false;
}

function findLatestRead(
  messages: TranscriptMessageSnapshot[] | undefined,
  filePath: string
): ReadProgress | null {
  if (!messages) {
    return null;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.kind !== "tool_result" ||
      getTranscriptToolName(message) !== "Read"
    ) {
      continue;
    }

    const llmContent =
      getTranscriptMessageMetadata(message)?.llmContent &&
      typeof getTranscriptMessageMetadata(message)?.llmContent === "object"
        ? (getTranscriptMessageMetadata(message)?.llmContent as Record<string, unknown>)
        : null;
    const readFile = llmContent?.file;
    if (!readFile || typeof readFile !== "object") {
      continue;
    }

    const fileRecord = readFile as ReadFilePayload;
    if (fileRecord.file_path !== filePath) {
      continue;
    }

    const startLine =
      typeof fileRecord.start_line === "number"
        ? fileRecord.start_line
        : Number(fileRecord.start_line);
    const numLines =
      typeof fileRecord.num_lines === "number"
        ? fileRecord.num_lines
        : Number(fileRecord.num_lines);
    const totalLines =
      typeof fileRecord.total_lines === "number"
        ? fileRecord.total_lines
        : Number(fileRecord.total_lines);
    const hasExplicitReadMode =
      typeof fileRecord.read_mode === "string" || typeof fileRecord.is_full_file === "boolean";
    const isFullFile = hasExplicitReadMode
      ? fileRecord.is_full_file === true || fileRecord.read_mode === "full_file"
      : startLine === 0 && Number.isFinite(numLines) && Number.isFinite(totalLines) && numLines === totalLines;

    return {
      numLines: Number.isFinite(numLines) ? numLines : 0,
      totalLines: Number.isFinite(totalLines) ? totalLines : 0,
      startLine: Number.isFinite(startLine) ? startLine : 0,
      readMode:
        fileRecord.read_mode === "full_file" || fileRecord.read_mode === "partial_preview"
          ? fileRecord.read_mode
          : (isFullFile ? "full_file" : "unknown")
    };
  }

  return null;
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
- Set create_directories when the parent directory does not exist yet.
- For large outputs, do not send one huge Write payload by default. Write a small valid skeleton first, then use Edit to add the remaining content in smaller steps.
- If a previous Write failed because the arguments were truncated or incomplete, retry with a smaller complete payload instead of resending the same oversized content.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: {
        type: "string",
        description: "workspace 鍐呯洰鏍囨枃浠剁殑缁濆璺緞銆?"
      },
      content: {
        type: "string",
        description: "鏂囦欢鏈€缁堢殑瀹屾暣鍐呭銆?"
      },
      create_directories: {
        type: "boolean",
        description: "鏄惁鍒涘缓缂哄け鐨勭埗鐩綍銆?"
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

    if (findLatestFullRead(context.transcriptMessages, input.file_path)) {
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

    if (input.create_directories) {
      fs.mkdirSync(path.dirname(input.file_path), { recursive: true });
    }

    fs.writeFileSync(input.file_path, input.content, "utf8");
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
        summary: formatFileChangeSummary(display),
        created: fileExists ? false : true,
        bytes_written: Buffer.byteLength(input.content, "utf8"),
        content_preview: truncatePreview(input.content, 1000)
      }
    };
  }
});
