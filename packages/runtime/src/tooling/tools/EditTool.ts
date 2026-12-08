import { createHash } from "node:crypto";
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
  findLatestReadSnapshot,
  truncatePreview,
  type ReadSnapshot
} from "../common.ts";

type EditToolInput = {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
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
  return findLatestReadSnapshot(messages, filePath, (_fileRecord, fields) => fields.isFullFile);
}

function findLatestRead(
  messages: TranscriptMessageSnapshot[] | undefined,
  filePath: string
): Omit<ReadSnapshot, "content"> | null {
  return findLatestReadSnapshot(messages, filePath);
}

function formatReadProgress(readSnapshot: Omit<ReadSnapshot, "content"> | null): string {
  if (!readSnapshot) {
    return "No previous Read result for this file was found in the current session.";
  }

  const modeText =
    readSnapshot.readMode === "unknown" ? "unknown mode" : readSnapshot.readMode;
  return `Last Read covered ${readSnapshot.numLines}/${readSnapshot.totalLines} lines starting at line ${readSnapshot.startLine} (${modeText}).`;
}

function normalizeQuotes(str: string): string {
  return str
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

function extractSourceSliceByLines(
  source: string,
  startLineIdx: number,
  endLineIdx: number,
  endsWithNewline: boolean
): string {
  const parts = source.split(/(\r?\n)/);
  let result = "";
  for (let k = startLineIdx; k <= endLineIdx; k += 1) {
    const lineContent = parts[k * 2] ?? "";
    const lineBreak = parts[k * 2 + 1] ?? "";
    result += lineContent;
    if (k < endLineIdx || endsWithNewline) {
      result += lineBreak;
    }
  }
  return result;
}

function adaptLineEndings(targetString: string, sampleOriginal: string): string {
  if (sampleOriginal.includes("\r\n") && !targetString.includes("\r\n")) {
    return targetString.replace(/\n/g, "\r\n");
  }
  return targetString;
}

function getActualMatchedString(source: string, oldString: string): string | null {
  // Level 1: 严格全等匹配
  if (source.includes(oldString)) {
    return oldString;
  }

  if (!oldString) {
    return null;
  }

  const endsWithNewline = oldString.endsWith("\n") || oldString.endsWith("\r\n");
  const oldStringWithoutTrailingNewline = endsWithNewline
    ? oldString.replace(/\r?\n$/, "")
    : oldString;
  const sourceLinesRaw = source.split(/\r?\n/);
  const oldLinesRaw = oldStringWithoutTrailingNewline.split(/\r?\n/);
  const oldLineCount = oldLinesRaw.length;

  if (oldLineCount === 0 || sourceLinesRaw.length < oldLineCount) {
    return null;
  }

  // Level 2: 换行符统一（CRLF vs LF）比对
  for (let i = 0; i <= sourceLinesRaw.length - oldLineCount; i += 1) {
    let matches = true;
    for (let j = 0; j < oldLineCount; j += 1) {
      if (sourceLinesRaw[i + j] !== oldLinesRaw[j]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return extractSourceSliceByLines(source, i, i + oldLineCount - 1, endsWithNewline);
    }
  }

  // Level 3: 引号归一化（全角弯引号 vs 直引号）比对
  const oldLinesNormQuotes = oldLinesRaw.map(normalizeQuotes);
  for (let i = 0; i <= sourceLinesRaw.length - oldLineCount; i += 1) {
    let matches = true;
    for (let j = 0; j < oldLineCount; j += 1) {
      if (normalizeQuotes(sourceLinesRaw[i + j]) !== oldLinesNormQuotes[j]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return extractSourceSliceByLines(source, i, i + oldLineCount - 1, endsWithNewline);
    }
  }

  // Level 4: 逐行行末空格归一化（trimEnd）比对
  const oldLinesTrimEnd = oldLinesNormQuotes.map((line) => line.trimEnd());
  for (let i = 0; i <= sourceLinesRaw.length - oldLineCount; i += 1) {
    let matches = true;
    for (let j = 0; j < oldLineCount; j += 1) {
      if (normalizeQuotes(sourceLinesRaw[i + j]).trimEnd() !== oldLinesTrimEnd[j]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return extractSourceSliceByLines(source, i, i + oldLineCount - 1, endsWithNewline);
    }
  }

  // Level 5: 逐行行首尾宽松匹配（针对多行代码块，两端空白缩进平滑）
  if (oldLineCount >= 2) {
    const oldLinesTrimBoth = oldLinesNormQuotes.map((line) => line.trim());
    const candidateMatches: number[] = [];
    for (let i = 0; i <= sourceLinesRaw.length - oldLineCount; i += 1) {
      let matches = true;
      for (let j = 0; j < oldLineCount; j += 1) {
        if (normalizeQuotes(sourceLinesRaw[i + j]).trim() !== oldLinesTrimBoth[j]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        candidateMatches.push(i);
      }
    }
    if (candidateMatches.length === 1) {
      const matchIndex = candidateMatches[0];
      return extractSourceSliceByLines(source, matchIndex, matchIndex + oldLineCount - 1, endsWithNewline);
    }
    if (candidateMatches.length > 1) {
      const firstMatchIndex = candidateMatches[0];
      return extractSourceSliceByLines(
        source,
        firstMatchIndex,
        firstMatchIndex + oldLineCount - 1,
        endsWithNewline
      );
    }
  }

  return null;
}

function realignNewStringIndentation(
  oldString: string,
  actualMatchedString: string,
  newString: string
): string {
  const oldFirstIndent = oldString.match(/^[ \t]*/)?.[0] ?? "";
  const actualFirstIndent = actualMatchedString.match(/^[ \t]*/)?.[0] ?? "";
  if (oldFirstIndent === actualFirstIndent) {
    return newString;
  }

  const lineEnding = actualMatchedString.includes("\r\n") ? "\r\n" : "\n";
  const lines = newString.split(/\r?\n/);
  const adjusted = lines.map((line) => {
    if (!line.trim()) {
      return line;
    }
    if (actualFirstIndent.length > oldFirstIndent.length && actualFirstIndent.startsWith(oldFirstIndent)) {
      const extraIndent = actualFirstIndent.slice(oldFirstIndent.length);
      return `${extraIndent}${line}`;
    }
    if (oldFirstIndent.length > actualFirstIndent.length && oldFirstIndent.startsWith(actualFirstIndent)) {
      const removeIndent = oldFirstIndent.slice(actualFirstIndent.length);
      return line.startsWith(removeIndent) ? line.slice(removeIndent.length) : line;
    }
    return line;
  });
  return adjusted.join(lineEnding);
}

function replaceContent(source: string, oldString: string, newString: string, replaceAll: boolean): string {
  const adaptedNewString = adaptLineEndings(newString, oldString);
  if (replaceAll) {
    return source.split(oldString).join(adaptedNewString);
  }

  const index = source.indexOf(oldString);
  return `${source.slice(0, index)}${adaptedNewString}${source.slice(index + oldString.length)}`;
}

function validateReadPreconditions(
  input: EditToolInput,
  context: ToolExecutionContext,
  currentContent: string
): ReadSnapshot {
  // 1. 优先查找 Full Read
  let readSnapshot = findLatestFullRead(context.transcriptMessages, input.file_path);

  // 2. 如果没有 Full Read，检查是否有针对超大文件（行数 > 200 或字符 > 50,000）的定向读取，以解除超大文件死锁
  if (!readSnapshot) {
    const latestRead = findLatestRead(context.transcriptMessages, input.file_path);
    if (!latestRead) {
      throwEditError(
        `File has not been fully read in this session. Use Read on the file before editing it. ${formatReadProgress(null)}`,
        "file_not_read",
        {
          file_path: input.file_path,
          requires_full_read: true,
          last_read: null
        }
      );
    }

    const currentLines = currentContent.split(/\r?\n/);
    const isLargeFile = latestRead.totalLines > 200 || currentContent.length > 50_000;

    // 对于超大文件，若最近定向读取的行范围覆盖了要编辑的 old_string，则解除全读死锁，允许安全局部修改
    if (isLargeFile) {
      const startLine = latestRead.startLine ?? 0;
      const numLines = latestRead.numLines ?? 0;
      const coveredSlice = currentLines.slice(startLine, startLine + numLines).join("\n");
      const matchedInCoveredSlice = getActualMatchedString(coveredSlice, input.old_string);

      if (matchedInCoveredSlice) {
        readSnapshot = latestRead as ReadSnapshot;
      }
    }

    if (!readSnapshot) {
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
  }

  // 3. 检查文件自读取后是否已被修改（通过 contentSha 进行抗篡改校验）
  if (readSnapshot.contentSha !== undefined) {
    const currentSha = createHash("sha1").update(currentContent).digest("hex");
    if (currentSha !== readSnapshot.contentSha) {
      throwEditError(
        "File has been modified since it was read. Read it again before attempting to edit it.",
        "file_modified_since_read",
        {
          file_path: input.file_path,
          read_at: readSnapshot.readAt
        }
      );
    }
  } else if (readSnapshot.readMode === "full_file" && "content" in readSnapshot && currentContent !== (readSnapshot as ReadSnapshot).content) {
    // Fallback for older transcripts recorded before content_sha existed.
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
- 在当前 session 中，使用 Edit 前必须先 Read 该文件（完整读取或针对目标区段的定向读取均可）。
- old_string 请传入真实代码，不要包含 Read 工具返回的行号和竖线前缀。
- 工具具备智能容错能力：自适应引号格式（直引号/弯引号）、换行符（CRLF/LF）及行末空格。
- 默认情况下，old_string 必须且只能在文件中唯一匹配。
- 只有当每一处匹配都应该按同样方式修改时，才设置 replace_all: true。`,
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

    const alignedNewString = realignNewStringIndentation(
      input.old_string,
      actualMatchedString,
      input.new_string
    );
    const nextContent = replaceContent(
      currentContent,
      actualMatchedString,
      alignedNewString,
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
    const nextContentSha = createHash("sha1").update(nextContent, "utf8").digest("hex");

    return {
      rawOutputText: unifiedDiffText,
      preview: truncatePreview(formatFileChangeSummary(display)),
      mimeType: "text/plain",
      display,
      artifactKind: "diff" as const,
      llmContent: {
        file_path: input.file_path,
        content_sha: nextContentSha,
        summary: formatFileChangeSummary(display),
        actual_matched_string: truncatePreview(actualMatchedString, 500),
        match_count: matchCount,
        replace_all: Boolean(input.replace_all),
        old_string_preview: truncatePreview(input.old_string, 400),
        new_string_preview: truncatePreview(alignedNewString, 400)
      }
    };
  }
});
