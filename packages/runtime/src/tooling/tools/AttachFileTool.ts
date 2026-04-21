import path from "node:path";
import { buildTool } from "../buildTool.ts";
import {
  coerceOptionalString,
  coerceRequiredString,
  ensureExistingFile,
  ensurePathInsideWorkspace
} from "../common.ts";

type AttachFileToolInput = {
  file_path: string;
  message?: string;
};

export const AttachFileTool = buildTool({
  name: "AttachFile",
  aliases: [],
  description: `Publish an existing workspace file as a chat attachment for the user.

Use this after creating or updating a file that should be delivered in the chat UI.
- file_path must be an absolute path inside the workspace or current session directories.
- The file must already exist.
- message is an optional short assistant note shown above the attachment card.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: {
        type: "string",
        description: "Absolute workspace file path to publish as a chat attachment."
      },
      message: {
        type: "string",
        description: "Optional short assistant note shown with the attachment."
      }
    },
    required: ["file_path"]
  },
  maxResultSizeChars: 8_000,
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input, context): AttachFileToolInput {
    return {
      file_path: ensurePathInsideWorkspace(
        context.workspaceRoot,
        coerceRequiredString(input.file_path, "file_path"),
        context.accessPermission,
        { allowedRoots: context.allowedRoots }
      ),
      message: coerceOptionalString(input.message, "message")
    };
  },
  getInputSummary(input): string {
    return path.basename(input.file_path);
  },
  getStepTitle(input): string {
    return `Attach file ${path.basename(input.file_path)}`;
  },
  async execute(input, context) {
    ensureExistingFile(input.file_path);
    if (!context.attachFile || !context.workspaceId || !context.sessionId) {
      throw new Error("Attachment publishing is not available in this runtime context.");
    }

    const attachment = context.attachFile({
      workspaceRoot: context.workspaceRoot,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId,
      filePath: input.file_path,
      source: "agent_generated"
    });
    const preview = `Published attachment ${attachment.name} (${attachment.mimeType}, ${attachment.sizeBytes} bytes).`;

    return {
      rawOutputText: preview,
      preview,
      mimeType: "application/json",
      artifactKind: "file" as const,
      llmContent: {
        attachment: {
          asset_id: attachment.assetId,
          name: attachment.name,
          mime_type: attachment.mimeType,
          size_bytes: attachment.sizeBytes,
          preview_kind: attachment.previewKind
        }
      },
      newMessages: [
        {
          role: "assistant",
          kind: "text",
          contentText: input.message?.trim() || `已附上文件 ${attachment.name}。`,
          attachments: [attachment]
        }
      ],
      contextModifier: {
        latestSummary: preview
      }
    };
  }
});
