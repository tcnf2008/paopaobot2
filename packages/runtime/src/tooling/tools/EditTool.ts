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
  ToolExecutionError,
  type ToolExecutionContext
} from "../types.ts";
import {
  coerceOptionalBoolean,
  coerceRequiredString,
  ensureExistingFile,
  ensurePathInsideWorkspace,
  truncatePreview
} from "../common.ts";

type EditToolInput = {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
};

type ReadSnapshot = {
  content: string;
  totalLines: number;
  numLines: number;
  startLine: number;
  readMode: "full_file" | "partial_preview" | "unknown";
  readAt: string;
};

type ReadFilePayload = {
  file_path?: unknown;
  content?: unknown;
  start_line?: unknown;
  num_lines?: unknown;
  total_lines?: unknown;
  read_mode?: unknown;
  is_full_file?: unknown;
};

function throwEditError(
  message: string,
  code: string,
  llmContent: Record<string, unknown> = {}
): never {
  throw new ToolExecutionError(message, {
    code,
    llmContent
  });
}

function countMatches(source: string, needle: string): number {
  if (!needle) {
    return 0;
  }

  let count = 0;
  let position = 0;
  while (true) {
    const nextIndex = source.indexOf(needle, position);
    if (nextIndex === -1) {
      return count;
    }
    count += 1;
    position = nextIndex + needle.length;
  }
}

function findLatestFullRead(
  messages: TranscriptMessageSnapshot[] | undefined,
  filePath: string
): ReadSnapshot | null {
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

    const file = getTranscriptMessageMetadata(message)?.llmContent;
    const readFile = file && typeof file === "object" ? (file as Record<string, unknown>).file : null;
    if (!readFile || typeof readFile !== "object") {
      continue;
    }

    const fileRecord = readFile as ReadFilePayload;
    if (fileRecord.file_path !== filePath) {
      continue;
    }

    const startLine =
      typeof fileRecord.start_line === "number" ? fileRecord.start_line : Number(fileRecord.start_line);
    const numLines =
      typeof fileRecord.num_lines === "number" ? fileRecord.num_lines : Number(fileRecord.num_lines);
    const totalLines =
      typeof fileRecord.total_lines === "number"
        ? fileRecord.total_lines
        : Number(fileRecord.total_lines);
    const hasExplicitReadMode =
      typeof fileRecord.read_mode === "string" || typeof fileRecord.is_full_file === "boolean";
    const isFullFile = hasExplicitReadMode
      ? fileRecord.is_full_file === true || fileRecord.read_mode === "full_file"
      : startLine === 0 && Number.isFinite(numLines) && Number.isFinite(totalLines) && numLines === totalLines;
    if (!isFullFile) {
      continue;
    }

    return {
      content: typeof fileRecord.content === "string" ? fileRecord.content : "",
      numLines: Number.isFinite(numLines) ? numLines : 0,
      startLine: Number.isFinite(startLine) ? startLine : 0,
      totalLines: Number.isFinite(totalLines) ? totalLines : 0,
      readMode:
        fileRecord.read_mode === "full_file" || fileRecord.read_mode === "partial_preview"
          ? fileRecord.read_mode
          : (isFullFile ? "full_file" : "unknown"),
      readAt: message.createdAt
    };
  }

  return null;
}

function findLatestRead(
  messages: TranscriptMessageSnapshot[] | undefined,
  filePath: string
): Omit<ReadSnapshot, "content"> | null {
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

    const file = getTranscriptMessageMetadata(message)?.llmContent;
    const readFile = file && typeof file === "object" ? (file as Record<string, unknown>).file : null;
    if (!readFile || typeof readFile !== "object") {
      continue;
    }

    const fileRecord = readFile as ReadFilePayload;
    if (fileRecord.file_path !== filePath) {
      continue;
    }

    const startLine =
      typeof fileRecord.start_line === "number" ? fileRecord.start_line : Number(fileRecord.start_line);
    const numLines =
      typeof fileRecord.num_lines === "number" ? fileRecord.num_lines : Number(fileRecord.num_lines);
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
      startLine: Number.isFinite(startLine) ? startLine : 0,
      totalLines: Number.isFinite(totalLines) ? totalLines : 0,
      readMode:
        fileRecord.read_mode === "full_file" || fileRecord.read_mode === "partial_preview"
          ? fileRecord.read_mode
          : (isFullFile ? "full_file" : "unknown"),
      readAt: message.createdAt
    };
  }

  return null;
}

function formatReadProgress(readSnapshot: Omit<ReadSnapshot, "content"> | null): string {
  if (!readSnapshot) {
    return "No previous Read result for this file was found in the current session.";
  }

  const modeText =
    readSnapshot.readMode === "unknown" ? "unknown mode" : readSnapshot.readMode;
  return `Last Read covered ${readSnapshot.numLines}/${readSnapshot.totalLines} lines starting at line ${readSnapshot.startLine} (${modeText}).`;
}

function getActualMatchedString(source: string, oldString: string): string | null {
  return source.includes(oldString) ? oldString : null;
}

function replaceContent(source: string, oldString: string, newString: string, replaceAll: boolean): string {
  if (replaceAll) {
    return source.split(oldString).join(newString);
  }

  const index = source.indexOf(oldString);
  return `${source.slice(0, index)}${newString}${source.slice(index + oldString.length)}`;
}

function validateReadPreconditions(
  input: EditToolInput,
  context: ToolExecutionContext,
  currentContent: string
): ReadSnapshot {
  const readSnapshot = findLatestFullRead(context.transcriptMessages, input.file_path);
  if (!readSnapshot) {
    const latestRead = findLatestRead(context.transcriptMessages, input.file_path);
    throwEditError(
      `File has not been fully read in this session. Use Read on the file before editing it. ${formatReadProgress(latestRead)}`,
      "file_not_read",
      {
        file_path: input.file_path,
        requires_full_read: true,
        last_read: latestRead
      }
    );
  }

  if (currentContent !== readSnapshot.content) {
    throwEditError(
      "File has been modified since it was read. Read it again before attempting to edit it.",
      "file_modified_since_read",
      {
        file_path: input.file_path,
        read_at: readSnapshot.readAt
      }
    );
  }

  return readSnapshot;
}

export const EditTool = buildTool({
  name: "Edit",
  description: `对现有文件执行定向字符串替换。

用法：
- Edit 使用 Claude Code 风格参数：file_path、old_string、new_string、replace_all。
- file_path 可以位于 workspace 内，或当前 session 的受控运行目录内。
- 在当前 session 中，使用 Edit 前必须先完整 Read 该文件。
- 默认情况下，old_string 必须且只能精确匹配一次。
- 只有当每一处匹配都应该按同样方式修改时，才设置 replace_all。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: {
        type: "string",
        description: "workspace 内目标文件的绝对路径。"
      },
      old_string: {
        type: "string",
        description: "要被替换的精确现有内容。"
      },
      new_string: {
        type: "string",
        description: "替换后的内容。必须与 old_string 不同。"
      },
      replace_all: {
        type: "boolean",
        description: "是否替换所有精确匹配项。"
      }
    },
    required: ["file_path", "old_string", "new_string"]
  },
  maxResultSizeChars: 20_000,
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input, context): EditToolInput {
    return {
      file_path: ensurePathInsideWorkspace(
        context.workspaceRoot,
        coerceRequiredString(input.file_path, "file_path"),
        context.accessPermission,
        { allowedRoots: context.allowedRoots }
      ),
      old_string: typeof input.old_string === "string" ? input.old_string : "",
      new_string: typeof input.new_string === "string" ? input.new_string : "",
      replace_all: coerceOptionalBoolean(input.replace_all, "replace_all")
    };
  },
  getInputSummary(input): string {
    return path.relative(process.cwd(), input.file_path) || input.file_path;
  },
  getStepTitle(input): string {
    return `Edit file ${path.basename(input.file_path)}`;
  },
  async execute(input, context) {
    ensureExistingFile(input.file_path);

    if (input.old_string === input.new_string) {
      throwEditError(
        "No changes to make: old_string and new_string are exactly the same.",
        "no_op_edit",
        {
          file_path: input.file_path
        }
      );
    }

    const currentContent = fs.readFileSync(input.file_path, "utf8");
    validateReadPreconditions(input, context, currentContent);

    const actualMatchedString = getActualMatchedString(currentContent, input.old_string);
    if (!actualMatchedString) {
      throwEditError(
        "String to replace was not found in the file.",
        "string_not_found",
        {
          file_path: input.file_path,
          requested_old_string: truncatePreview(input.old_string, 500),
          match_count: 0
        }
      );
    }

    const matchCount = countMatches(currentContent, actualMatchedString);
    if (matchCount > 1 && !input.replace_all) {
      throwEditError(
        `Found ${matchCount} matches for old_string, but replace_all is false. Provide more context or set replace_all to true.`,
        "multiple_matches",
        {
          file_path: input.file_path,
          actual_matched_string: truncatePreview(actualMatchedString, 500),
          match_count: matchCount
        }
      );
    }

    const nextContent = replaceContent(
      currentContent,
      actualMatchedString,
      input.new_string,
      Boolean(input.replace_all)
    );
    const display = buildFileChangeDisplay({
      workspaceRoot: context.workspaceRoot,
      filePath: input.file_path,
      oldContent: currentContent,
      newContent: nextContent,
      action: "edited"
    });
    const unifiedDiffText = buildUnifiedDiffText(display);
    fs.writeFileSync(input.file_path, nextContent, "utf8");

    return {
      rawOutputText: unifiedDiffText,
      preview: truncatePreview(formatFileChangeSummary(display)),
      mimeType: "text/plain",
      display,
      artifactKind: "diff" as const,
      llmContent: {
        file_path: input.file_path,
        summary: formatFileChangeSummary(display),
        actual_matched_string: truncatePreview(actualMatchedString, 500),
        match_count: matchCount,
        replace_all: Boolean(input.replace_all),
        old_string_preview: truncatePreview(input.old_string, 400),
        new_string_preview: truncatePreview(input.new_string, 400)
      }
    };
  }
});
