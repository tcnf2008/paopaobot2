import fs from "node:fs";
import path from "node:path";
import { buildTool } from "../buildTool.ts";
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

export const WriteTool = buildTool({
  name: "Write",
  description: `Write a full file to the workspace.

Usage:
- Use Write when creating a new file or replacing an entire file intentionally.
- file_path must be an absolute path in the workspace.
- content is the complete final file contents.
- Set create_directories when the target parent directory does not exist yet.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: {
        type: "string",
        description: "Absolute path to the target file inside the workspace."
      },
      content: {
        type: "string",
        description: "Complete final file contents."
      },
      create_directories: {
        type: "boolean",
        description: "Whether to create missing parent directories."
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
        coerceRequiredString(input.file_path, "file_path")
      ),
      content: typeof input.content === "string" ? input.content : "",
      create_directories: coerceOptionalBoolean(input.create_directories, "create_directories")
    };
  },
  getInputSummary(input): string {
    return path.relative(process.cwd(), input.file_path) || input.file_path;
  },
  getStepTitle(input): string {
    return `Write file ${path.basename(input.file_path)}`;
  },
  async execute(input) {
    if (input.create_directories) {
      fs.mkdirSync(path.dirname(input.file_path), { recursive: true });
    }

    fs.writeFileSync(input.file_path, input.content, "utf8");

    return {
      rawOutputText: input.content,
      preview: truncatePreview(`Wrote ${input.file_path}\n${input.content}`),
      mimeType: "text/plain",
      artifactKind: "file" as const,
      llmContent: {
        file_path: input.file_path,
        bytes_written: Buffer.byteLength(input.content, "utf8"),
        content_preview: truncatePreview(input.content, 1000)
      }
    };
  }
});
