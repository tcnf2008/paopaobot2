import fs from "node:fs";
import path from "node:path";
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
      message.role !== "tool" ||
      message.kind !== "tool_result" ||
      message.contentJson?.toolName !== "Read"
    ) {
      continue;
    }

    const file = message.contentJson?.llmContent;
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
      totalLines: Number.isFinite(totalLines) ? totalLines : 0,
      readAt: message.createdAt
    };
  }

  return null;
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
    throwEditError(
      "File has not been fully read in this session. Use Read on the file before editing it.",
      "file_not_read",
      {
        file_path: input.file_path,
        requires_full_read: true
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
  description: `Apply a targeted string replacement to an existing file.

Usage:
- Edit uses Claude Code style arguments: file_path, old_string, new_string, replace_all.
- You must fully Read the file in the current session before using Edit.
- By default old_string must match exactly once.
- Set replace_all only when every occurrence should change the same way.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: {
        type: "string",
        description: "Absolute path to the file inside the workspace."
      },
      old_string: {
        type: "string",
        description: "Exact existing content to replace."
      },
      new_string: {
        type: "string",
        description: "Replacement content. Must differ from old_string."
      },
      replace_all: {
        type: "boolean",
        description: "Whether to replace all exact occurrences."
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
        context.accessPermission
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
