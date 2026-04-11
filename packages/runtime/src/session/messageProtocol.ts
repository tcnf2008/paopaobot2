import { sanitizeAssistantTextForDisplay } from "@paopao/shared";
import type { TranscriptMessageSnapshot } from "@paopao/shared";
import type { QueryProtocolMessage } from "../planning/prompt.ts";
import {
  getToolCallId,
  getToolName,
  type TranscriptNormalizationIssue
} from "./transcriptProtocol.ts";

const DEFAULT_TOOL_RESULT_CHAR_BUDGET = 1_200;
const DEFAULT_TOOL_RESULT_PREVIEW_CHARS = 320;
const DEFAULT_RECENT_TOOL_RESULT_COUNT = 4;
const MICROCOMPACT_TOOL_NAMES = new Set([
  "Read",
  "Bash",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch"
]);

export type TranscriptProtocolNormalization = {
  messages: QueryProtocolMessage[];
  droppedDuplicateToolUses: number;
  droppedOrphanToolResults: number;
  compactedToolResults: number;
  issues: TranscriptNormalizationIssue[];
};

type ToolUseMetadata = {
  toolName: string | null;
  inputSummary: string | null;
  input: Record<string, unknown> | null;
};

function truncateText(value: string, maxChars: number): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxChars) {
    return normalized;
  }

  return `${normalized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function buildAttachmentSummary(message: TranscriptMessageSnapshot): string | null {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  if (attachments.length === 0) {
    return null;
  }

  const lines = attachments.map((attachment, index) => {
    const previewLine = attachment.textPreview
      ? `\n   - text_preview: ${truncateText(attachment.textPreview, 180)}`
      : "";

    return [
      `${index + 1}. ${attachment.name}`,
      `   - attachment_id: ${attachment.assetId}`,
      `   - attachment_type: ${attachment.attachmentType}`,
      `   - attachment_uri: ${attachment.attachmentUri}`,
      `   - mime_type: ${attachment.mimeType}`,
      `   - size_bytes: ${attachment.sizeBytes}`,
      `   - preview_kind: ${attachment.previewKind}`,
      previewLine ? previewLine.slice(1) : null
    ]
      .filter(Boolean)
      .join("\n");
  });

  return ["Attachments:", ...lines].join("\n");
}

function mergeTextWithAttachmentSummary(
  text: string | null | undefined,
  message: TranscriptMessageSnapshot
): string {
  const base = text?.trim() ?? "";
  const attachmentSummary = buildAttachmentSummary(message);
  if (!attachmentSummary) {
    return base;
  }

  return base ? `${base}\n\n${attachmentSummary}` : attachmentSummary;
}

function readArtifactPath(message: TranscriptMessageSnapshot): string | null {
  const artifact = message.contentJson?.artifact;
  if (
    artifact &&
    typeof artifact === "object" &&
    typeof (artifact as Record<string, unknown>).path === "string"
  ) {
    return (artifact as Record<string, unknown>).path as string;
  }

  const persistedOutput =
    message.contentJson?.llmContent &&
    typeof message.contentJson.llmContent === "object" &&
    (message.contentJson.llmContent as Record<string, unknown>).persisted_output;
  if (
    persistedOutput &&
    typeof persistedOutput === "object" &&
    typeof (persistedOutput as Record<string, unknown>).path === "string"
  ) {
    return (persistedOutput as Record<string, unknown>).path as string;
  }

  return null;
}

function buildTargetHint(metadata: ToolUseMetadata): string | null {
  const input = metadata.input ?? {};

  switch (metadata.toolName) {
    case "Read":
      return typeof input.file_path === "string" ? `目标：${input.file_path}。` : null;
    case "Bash":
      return typeof input.command === "string"
        ? `命令：${truncateText(input.command, 140)}。`
        : null;
    case "Grep": {
      const parts = [
        typeof input.pattern === "string" ? `pattern=${truncateText(input.pattern, 80)}` : null,
        typeof input.path === "string" ? `path=${input.path}` : null
      ].filter(Boolean);
      return parts.length > 0 ? `搜索：${parts.join(", ")}。` : null;
    }
    case "Glob":
      return typeof input.pattern === "string" ? `模式：${input.pattern}。` : null;
    case "WebFetch":
      return typeof input.url === "string" ? `URL：${input.url}。` : null;
    case "WebSearch":
      return typeof input.query === "string"
        ? `查询：${truncateText(input.query, 140)}。`
        : null;
    default:
      return metadata.inputSummary ? `输入：${truncateText(metadata.inputSummary, 140)}。` : null;
  }
}

function shouldMicrocompactToolResult(
  message: TranscriptMessageSnapshot,
  metadata: ToolUseMetadata,
  recentToolResultIds: Set<string>,
  charBudget: number
): boolean {
  if (recentToolResultIds.has(message.id) || message.contentJson?.skipped === true) {
    return false;
  }

  const toolName = getToolName(message) ?? metadata.toolName;
  if (toolName && MICROCOMPACT_TOOL_NAMES.has(toolName)) {
    return true;
  }

  if (readArtifactPath(message)) {
    return true;
  }

  return message.contentText.length > charBudget;
}

function compactToolResultContent(
  message: TranscriptMessageSnapshot,
  metadata: ToolUseMetadata,
  maxPreviewChars: number
): string {
  const toolName = getToolName(message) ?? metadata.toolName ?? "tool";
  const preview = truncateText(message.contentText, maxPreviewChars);
  const targetHint = buildTargetHint(metadata);
  const artifactPath = readArtifactPath(message);

  return [
    `较早的 ${toolName} 结果已为模型上下文做 compact。`,
    targetHint,
    preview ? `预览：${preview}` : null,
    artifactPath ? `完整输出存储于 ${artifactPath}。` : null
  ]
    .filter(Boolean)
    .join(" ");
}

export function normalizeTranscriptForModel(
  messages: TranscriptMessageSnapshot[],
  options?: {
    issues?: TranscriptNormalizationIssue[];
    recentToolResultCount?: number;
    toolResultCharBudget?: number;
  }
): TranscriptProtocolNormalization {
  const normalized: QueryProtocolMessage[] = [];
  const seenToolUseIds = new Set<string>();
  const pendingToolUses = new Map<string, ToolUseMetadata>();
  const toolMessages = messages.filter((message) => message.role === "tool");
  const recentToolResultIds = new Set(
    toolMessages
      .slice(-1 * (options?.recentToolResultCount ?? DEFAULT_RECENT_TOOL_RESULT_COUNT))
      .map((message) => message.id)
  );
  let droppedDuplicateToolUses = 0;
  let droppedOrphanToolResults = 0;
  let compactedToolResults = 0;

  for (const message of messages) {
    if (message.role === "assistant" && message.kind === "tool_use") {
      const toolName = getToolName(message);
      const toolCallId = getToolCallId(message);
      if (!toolName || !toolCallId) {
        continue;
      }
      if (seenToolUseIds.has(toolCallId)) {
        droppedDuplicateToolUses += 1;
        continue;
      }

      seenToolUseIds.add(toolCallId);
      pendingToolUses.set(toolCallId, {
        toolName,
        inputSummary:
          typeof message.contentJson?.inputSummary === "string" ? message.contentJson.inputSummary : null,
        input:
          message.contentJson?.input && typeof message.contentJson.input === "object"
            ? (message.contentJson.input as Record<string, unknown>)
            : null
      });
      normalized.push({
        role: "assistant",
        content: sanitizeAssistantTextForDisplay(message.contentText || null, true),
        tool_calls: [
          {
            id: toolCallId,
            type: "function",
            function: {
              name: toolName,
              arguments: JSON.stringify(message.contentJson?.input ?? {})
            }
          }
        ]
      });
      continue;
    }

    if (message.role === "tool") {
      const toolCallId = getToolCallId(message);
      const pendingToolUse = toolCallId ? pendingToolUses.get(toolCallId) : null;
      if (!toolCallId || !pendingToolUse) {
        droppedOrphanToolResults += 1;
        continue;
      }

      pendingToolUses.delete(toolCallId);
      const shouldCompact = shouldMicrocompactToolResult(
        message,
        pendingToolUse,
        recentToolResultIds,
        options?.toolResultCharBudget ?? DEFAULT_TOOL_RESULT_CHAR_BUDGET
      );
      const content = shouldCompact
        ? compactToolResultContent(message, pendingToolUse, DEFAULT_TOOL_RESULT_PREVIEW_CHARS)
        : message.contentText;
      if (shouldCompact) {
        compactedToolResults += 1;
      }

      normalized.push({
        role: "tool",
        tool_call_id: toolCallId,
        content
      });
      continue;
    }

    if (message.role === "assistant") {
      normalized.push({
        role: "assistant",
        content: sanitizeAssistantTextForDisplay(
          mergeTextWithAttachmentSummary(message.contentText || null, message),
          false
        )
      });
      continue;
    }

    if (message.role === "system" || message.role === "user") {
      normalized.push({
        role: message.role,
        content: mergeTextWithAttachmentSummary(message.contentText, message)
      });
    }
  }

  return {
    messages: normalized,
    droppedDuplicateToolUses,
    droppedOrphanToolResults,
    compactedToolResults,
    issues: options?.issues ?? []
  };
}
