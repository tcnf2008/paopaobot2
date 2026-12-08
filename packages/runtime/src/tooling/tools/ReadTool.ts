import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildTool } from "../buildTool.ts";
import { ToolExecutionError } from "../types.ts";
import {
  coerceOptionalInteger,
  coerceRequiredString,
  ensureExistingFile,
  ensurePathInsideWorkspace,
  parseOptionalInt,
  tokenizeArgs,
  truncatePreview
} from "../common.ts";

type ReadToolInput = {
  file_path: string;
  offset?: number;
  limit?: number;
  read_all?: boolean;
};

type ReadMode = "full_file" | "partial_preview";

const DEFAULT_LIMIT = 200;

const BINARY_EXTENSIONS = new Set([
  ".zip", ".tar", ".gz", ".7z", ".rar", ".bz2", ".xz",
  ".exe", ".dll", ".so", ".dylib", ".wasm", ".node", ".bin", ".iso",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".mp3", ".mp4", ".wav", ".mov", ".avi", ".flac", ".ogg", ".m4a",
  ".pyc", ".class", ".jar", ".db", ".sqlite", ".sqlite3"
]);

const IMAGE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tiff"
]);

export function addLineNumbers(content: string, startLine1Based: number = 1): string {
  if (!content) {
    return "";
  }
  const lines = content.split(/\r?\n/);
  const maxLineNum = startLine1Based + lines.length - 1;
  const padWidth = Math.max(String(maxLineNum).length, 4);
  return lines
    .map((line, index) => `${String(startLine1Based + index).padStart(padWidth, " ")} | ${line}`)
    .join("\n");
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const checkLength = Math.min(buffer.length, 1024);
  for (let i = 0; i < checkLength; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

const READ_TOOL_DESCRIPTION = `从本地 workspace 文件系统读取文件。

用法：
- file_path 必须是绝对路径，不能是相对路径。
- file_path 可以位于 workspace 内，或当前 session 的受控运行目录内。
- 默认会从文件开头最多读取 ${DEFAULT_LIMIT} 行。
- 如果你需要显式读取完整文件，设置 read_all=true，不要自己猜测 limit。
- 当你已经知道需要哪个区段时，用 offset 和 limit 进行定向读取。
- 返回的文本每行前带有行号前缀（例如 "  12 | const a = 1;"），方便定位行号。
- 注意：后续使用 Edit 工具修改代码时，old_string 和 new_string 应填写代码原始内容，不要包含前面的行号与竖线前缀。
- 只要在当前 session 内使用 Read 查看过该文件（无论是全量读取还是通过 offset/limit 定向读取），均满足 Edit 的前置条件。
- 对于大文件，优先做更窄的定向读取，而不是反复读取整个文件。
- 这个工具只读取文本文件，不读取目录或非文本二进制文件。`;

export const ReadTool = buildTool({
  name: "Read",
  aliases: [],
  description: READ_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: {
        type: "string",
        description:
          "要读取的文件的绝对路径。不要使用相对路径。"
      },
      offset: {
        type: "integer",
        minimum: 0,
        description:
          "从 0 开始的起始行号。省略时从文件开头开始读取。"
      },
      limit: {
        type: "integer",
        minimum: 1,
        description:
          `最多返回的行数。和 offset 配合使用可以定向读取大文件。默认值为 ${DEFAULT_LIMIT}。`
      },
      read_all: {
        type: "boolean",
        description: "显式读取完整文件。设置为 true 时，不要再传 offset 或 limit。"
      }
    },
    required: ["file_path"]
  },
  maxResultSizeChars: Number.POSITIVE_INFINITY,
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  parseCommand(argsText, context): ReadToolInput | null {
    const tokens = tokenizeArgs(argsText);
    if (tokens.length === 0) {
      return null;
    }

    const filePathToken = tokens[0];
    let offset: number | undefined;
    let limit: number | undefined;
    let readAll: boolean | undefined;

    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === "--read-all") {
        readAll = true;
        continue;
      }
      if (token === "--offset") {
        offset = parseOptionalInt(tokens[index + 1], "--offset");
        index += 1;
        continue;
      }
      if (token === "--limit") {
        limit = parseOptionalInt(tokens[index + 1], "--limit");
        index += 1;
        continue;
      }
      throw new Error(`Unsupported Read flag: ${token}`);
    }

    return {
      file_path: ensurePathInsideWorkspace(
        context.workspaceRoot,
        filePathToken,
        context.accessPermission,
        { allowedRoots: context.allowedRoots }
      ),
      offset,
      limit,
      read_all: readAll
    };
  },
  normalizeInput(input, context): ReadToolInput {
    return {
      file_path: ensurePathInsideWorkspace(
        context.workspaceRoot,
        coerceRequiredString(input.file_path, "file_path"),
        context.accessPermission,
        { allowedRoots: context.allowedRoots }
      ),
      offset: coerceOptionalInteger(input.offset, "offset"),
      limit: coerceOptionalInteger(input.limit, "limit"),
      read_all: input.read_all === true ? true : undefined
    };
  },
  validateInput(input) {
    if (input.read_all && (typeof input.offset === "number" || typeof input.limit === "number")) {
      return {
        result: false,
        message: "Read with read_all=true cannot be combined with offset or limit.",
        code: "read_all_conflicts_with_paging",
        llmContent: {
          file_path: input.file_path,
          read_all: true
        }
      };
    }

    return { result: true };
  },
  getInputSummary(input): string {
    const pieces = [path.relative(process.cwd(), input.file_path) || input.file_path];
    if (input.read_all) {
      pieces.push("read_all=true");
    }
    if (typeof input.offset === "number") {
      pieces.push(`offset=${input.offset}`);
    }
    if (typeof input.limit === "number") {
      pieces.push(`limit=${input.limit}`);
    }
    return pieces.join(" ");
  },
  getStepTitle(input): string {
    return `Read file ${path.basename(input.file_path)}`;
  },
  async execute(input): Promise<{
    rawOutputText: string;
    preview: string;
    mimeType: string;
    llmContent: Record<string, unknown>;
  }> {
    ensureExistingFile(input.file_path);

    const stat = fs.statSync(input.file_path);
    const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20MB 安全上限，防止超大文件 OOM
    if (stat.size > MAX_FILE_SIZE) {
      throw new ToolExecutionError(
        `File size (${(stat.size / 1024 / 1024).toFixed(1)} MB) exceeds text reading limit of 20MB. Use Bash/Grep tools to inspect or slice large files.`,
        {
          code: "file_too_large",
          llmContent: { file_path: input.file_path, size_bytes: stat.size }
        }
      );
    }

    const ext = path.extname(input.file_path).toLowerCase();

    // 图片文件：返回图片元数据，并在体积 <= 5MB 时附带 image_attachment 供模型多模态视觉检查
    if (IMAGE_EXTENSIONS.has(ext)) {
      const sizeKb = (stat.size / 1024).toFixed(1);
      const mimeType = `image/${ext === ".jpg" ? "jpeg" : ext.slice(1)}`;
      const canAttachForVision = stat.size > 0 && stat.size <= 5 * 1024 * 1024;
      const rawOutputText = `[Image file: ${input.file_path} (${sizeKb} KB, ${ext.slice(1).toUpperCase()})]\n${canAttachForVision ? "Image attached for visual inspection." : "Image is too large (>5MB) for inline vision inspection."}`;
      return {
        rawOutputText,
        preview: truncatePreview(rawOutputText),
        mimeType,
        llmContent: {
          type: "image_info",
          file_path: input.file_path,
          size_bytes: stat.size,
          format: ext.slice(1),
          ...(canAttachForVision
            ? {
                image_attachment: {
                  mimeType,
                  filePath: input.file_path,
                  sizeBytes: stat.size
                }
              }
            : {})
        }
      };
    }

    // 二进制文件嗅探与防御（带 try-finally 确保 fd 释放）
    const fd = fs.openSync(input.file_path, "r");
    const headerBuffer = Buffer.alloc(1024);
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, headerBuffer, 0, 1024, 0);
    } finally {
      fs.closeSync(fd);
    }

    if (BINARY_EXTENSIONS.has(ext) || isBinaryBuffer(headerBuffer.subarray(0, bytesRead))) {
      throw new ToolExecutionError(
        `Cannot read binary file "${input.file_path}" as text. Use appropriate specialized tools or shell commands to inspect binary files.`,
        {
          code: "binary_file_not_supported",
          llmContent: { file_path: input.file_path, extension: ext }
        }
      );
    }

    const content = fs.readFileSync(input.file_path, "utf8");
    // Hash the full file content (regardless of which slice is returned) so
    // EditTool can detect "modified since read" without us storing the entire
    // file in the transcript. This is what unblocks Edit on large files: a
    // full read stays is_full_file=true even when the displayed text is
    // truncated for context budget.
    const contentSha = createHash("sha1").update(content).digest("hex");
    const allLines = content.split(/\r?\n/);
    const startLine = input.read_all ? 0 : (input.offset ?? 0);
    const limit = input.read_all ? allLines.length : (input.limit ?? DEFAULT_LIMIT);
    const endLine = startLine + limit;
    const selectedLines = allLines.slice(startLine, endLine);
    const selectedContent = selectedLines.join("\n");

    // 格式化输出带行号（1-based 对齐）
    const formattedWithLineNumbers = addLineNumbers(selectedContent, startLine + 1);

    const MAX_READ_CHARS = 50_000;
    let rawOutputText = formattedWithLineNumbers;
    let isTruncated = false;
    // finalReadMode/finalIsFullFile describe the *logical* read (did it cover
    // the whole file?), independent of whether the displayed text was capped.
    const finalReadMode = getReadMode({
      startLine,
      selectedLineCount: selectedLines.length,
      totalLineCount: allLines.length
    });
    const finalIsFullFile = isFullFileRead({
      startLine,
      selectedLineCount: selectedLines.length,
      totalLineCount: allLines.length
    });

    let returnedLineCount = formattedWithLineNumbers.split(/\r?\n/).length;

    if (formattedWithLineNumbers.length > MAX_READ_CHARS) {
      // The model cannot see past this many chars in one tool result, but the
      // read still logically covered the whole file (is_full_file stays true);
      // is_truncated signals the display was capped. Use targeted reads (offset/
      // limit) to inspect the rest, and rely on content_sha for edit staleness.
      isTruncated = true;
      const lastNewline = formattedWithLineNumbers.lastIndexOf("\n", MAX_READ_CHARS);
      const cutIndex = lastNewline > MAX_READ_CHARS * 0.8 ? lastNewline : MAX_READ_CHARS;
      const slicedContent = formattedWithLineNumbers.slice(0, cutIndex);
      returnedLineCount = slicedContent.split(/\r?\n/).length;
      rawOutputText = slicedContent + `\n\n[WARNING: Content truncated at ${cutIndex.toLocaleString()} characters. The file is larger than 50,000 characters. To view subsequent content, you can use search (Grep) tools or run shell/bash scripts/commands to sample or read specific parts of the file.]`;
    }

    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText || "(empty file)"),
      mimeType: "text/plain",
      llmContent: {
        type: "text",
        file: {
          file_path: input.file_path,
          content: rawOutputText,
          content_sha: contentSha,
          num_lines: returnedLineCount,
          start_line: startLine,
          total_lines: allLines.length,
          read_mode: finalReadMode,
          is_full_file: finalIsFullFile,
          is_truncated: isTruncated
        }
      }
    };
  }
});

function isFullFileRead(input: {
  startLine: number;
  selectedLineCount: number;
  totalLineCount: number;
}): boolean {
  return input.startLine === 0 && input.selectedLineCount === input.totalLineCount;
}

function getReadMode(input: {
  startLine: number;
  selectedLineCount: number;
  totalLineCount: number;
}): ReadMode {
  return isFullFileRead(input) ? "full_file" : "partial_preview";
}
