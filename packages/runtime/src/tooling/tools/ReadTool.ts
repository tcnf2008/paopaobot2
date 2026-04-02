import fs from "node:fs";
import path from "node:path";
import { buildTool } from "../buildTool.ts";
import { ensureExistingFile, ensurePathInsideWorkspace, parseOptionalInt, tokenizeArgs, truncatePreview } from "../common.ts";

type ReadToolInput = {
  file_path: string;
  offset?: number;
  limit?: number;
};

const DEFAULT_LIMIT = 200;
const MAX_SEGMENT_CHARS = 120_000;

export const ReadTool = buildTool({
  name: "Read",
  aliases: [],
  description:
    "Read a file from the workspace. Use absolute file_path and optional offset/limit for segmented reads.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: {
        type: "string",
        description: "Absolute path to the file that should be read."
      },
      offset: {
        type: "integer",
        minimum: 0,
        description: "Zero-based starting line number."
      },
      limit: {
        type: "integer",
        minimum: 1,
        description: "Maximum number of lines to return."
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
      file_path: ensurePathInsideWorkspace(context.workspaceRoot, filePathToken),
      offset,
      limit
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
          total_lines: allLines.length
        }
      }
    };
  }
});
