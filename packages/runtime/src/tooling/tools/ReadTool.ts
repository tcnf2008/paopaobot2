import fs from "node:fs";
import path from "node:path";
import { buildTool } from "../buildTool.ts";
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
};

type ReadMode = "full_file" | "partial_preview";

const DEFAULT_LIMIT = 200;
const MAX_SEGMENT_CHARS = 120_000;
const READ_TOOL_DESCRIPTION = `Read a file from the local workspace filesystem.

Usage:
- The file_path parameter must be an absolute path, not a relative path.
- By default this reads up to ${DEFAULT_LIMIT} lines starting from the beginning of the file.
- Use offset and limit for targeted reads when you already know which section you need.
- Read results explicitly report whether they are a full_file read or a partial_preview.
- Only a full_file read satisfies Edit's read-before-write precondition.
- Prefer narrower reads for large files instead of repeatedly reading the whole file.
- This tool only reads files, not directories.
- Read results are not automatically persisted as large tool_result artifacts. If the requested segment is too large, narrow the read range instead.`;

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
          "Absolute path to the file to read. Do not use a relative path."
      },
      offset: {
        type: "integer",
        minimum: 0,
        description:
          "Zero-based starting line number. Omit this to start from the beginning of the file."
      },
      limit: {
        type: "integer",
        minimum: 1,
        description:
          "Maximum number of lines to return. Use this with offset for targeted reads of large files. Defaults to 200."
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

    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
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
        context.accessPermission
      ),
      offset,
      limit
    };
  },
  normalizeInput(input, context): ReadToolInput {
    return {
      file_path: ensurePathInsideWorkspace(
        context.workspaceRoot,
        coerceRequiredString(input.file_path, "file_path"),
        context.accessPermission
      ),
      offset: coerceOptionalInteger(input.offset, "offset"),
      limit: coerceOptionalInteger(input.limit, "limit")
    };
  },
  getInputSummary(input): string {
    const pieces = [path.relative(process.cwd(), input.file_path) || input.file_path];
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

    const content = fs.readFileSync(input.file_path, "utf8");
    const allLines = content.split(/\r?\n/);
    const startLine = input.offset ?? 0;
    const limit = input.limit ?? DEFAULT_LIMIT;
    const endLine = startLine + limit;
    const selectedLines = allLines.slice(startLine, endLine);
    const selectedContent = selectedLines.join("\n");

    if (selectedContent.length > MAX_SEGMENT_CHARS) {
      throw new Error(
        "Read result is too large. Narrow the request with --offset and --limit instead of persisting the read result."
      );
    }

    return {
      rawOutputText: selectedContent,
      preview: truncatePreview(selectedContent || "(empty file)"),
      mimeType: "text/plain",
      llmContent: {
        type: "text",
        file: {
          file_path: input.file_path,
          content: selectedContent,
          num_lines: selectedLines.length,
          start_line: startLine,
          total_lines: allLines.length,
          read_mode: getReadMode({
            startLine,
            selectedLineCount: selectedLines.length,
            totalLineCount: allLines.length
          }),
          is_full_file: isFullFileRead({
            startLine,
            selectedLineCount: selectedLines.length,
            totalLineCount: allLines.length
          })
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
