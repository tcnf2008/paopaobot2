import {
  getTranscriptMessageMetadata,
  getTranscriptMessageText,
  getTranscriptToolInput,
  getTranscriptToolResultText,
  sanitizeAssistantTextForDisplay
} from "@paopao/shared";
import type { TranscriptMessageSnapshot } from "@paopao/shared";
import type { QueryProtocolMessage } from "../planning/prompt.ts";
import {
  getToolCallId,
  getToolName,
  type TranscriptNormalizationIssue
} from "./transcriptProtocol.ts";

const DEFAULT_TOOL_RESULT_CHAR_BUDGET = 10_000;
const DEFAULT_TOOL_RESULT_PREVIEW_CHARS = 1_000;
const DEFAULT_RECENT_TOOL_RESULT_COUNT = 8;
const DEFAULT_COLLAPSE_THRESHOLD_TOOL_CALLS = 12;

export type TranscriptProtocolNormalization = {
  messages: QueryProtocolMessage[];
  droppedDuplicateToolUses: number;
  droppedOrphanToolResults: number;
  compactedToolResults: number;
  collapsedToolCalls: number;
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
  const metadata = getTranscriptMessageMetadata(message);
  const artifact = metadata?.artifact;
  if (
    artifact &&
    typeof artifact === "object" &&
    typeof (artifact as Record<string, unknown>).path === "string"
  ) {
    return (artifact as Record<string, unknown>).path as string;
  }

  const persistedOutput =
    metadata?.llmContent &&
    typeof metadata.llmContent === "object" &&
    (metadata.llmContent as Record<string, unknown>).persisted_output;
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
  recentToolResultIds: Set<string>,
  charBudget: number
): boolean {
  if (recentToolResultIds.has(message.id) || getTranscriptMessageMetadata(message)?.skipped === true) {
    return false;
  }

  return getTranscriptToolResultText(message).length > charBudget;
}

function compactToolResultContent(
  message: TranscriptMessageSnapshot,
  metadata: ToolUseMetadata,
  maxPreviewChars: number
): string {
  const toolName = getToolName(message) ?? metadata.toolName ?? "tool";
  const preview = truncateText(getTranscriptToolResultText(message), maxPreviewChars);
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
    collapseContext?: boolean;
    collapseThresholdToolCalls?: number;
  }
): TranscriptProtocolNormalization {
  const normalized: QueryProtocolMessage[] = [];
  const seenToolUseIds = new Set<string>();
  const pendingToolUses = new Map<string, ToolUseMetadata>();
  const toolMessages = messages.filter(
    (message) => message.role === "tool" || message.kind === "tool_result" || message.kind === "error"
  );
  const recentToolResultIds = new Set(
    toolMessages
      .slice(-1 * (options?.recentToolResultCount ?? DEFAULT_RECENT_TOOL_RESULT_COUNT))
      .map((message) => message.id)
  );

  const collapseThreshold =
    options?.collapseThresholdToolCalls ??
    options?.recentToolResultCount ??
    DEFAULT_COLLAPSE_THRESHOLD_TOOL_CALLS;
  const collapsibleToolResultIds = new Set(
    toolMessages.length > collapseThreshold
      ? toolMessages.slice(0, toolMessages.length - collapseThreshold).map((m) => m.id)
      : []
  );

  let droppedDuplicateToolUses = 0;
  let droppedOrphanToolResults = 0;
  let compactedToolResults = 0;
  let collapsedToolCalls = 0;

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
          typeof getTranscriptMessageMetadata(message)?.inputSummary === "string"
            ? (getTranscriptMessageMetadata(message)?.inputSummary as string)
            : null,
        input: getTranscriptToolInput(message)
      });
      normalized.push({
        role: "assistant",
        content: sanitizeAssistantTextForDisplay(getTranscriptMessageText(message) || null, true),
        tool_calls: [
          {
            id: toolCallId,
            type: "function",
            function: {
              name: toolName,
              arguments: JSON.stringify(getTranscriptToolInput(message) ?? {})
            }
          }
        ]
      });
      continue;
    }

    if (message.role === "tool" || message.kind === "tool_result" || message.kind === "error") {
      const toolCallId = getToolCallId(message);
      const pendingToolUse = toolCallId ? pendingToolUses.get(toolCallId) : null;
      if (!toolCallId || !pendingToolUse) {
        droppedOrphanToolResults += 1;
        continue;
      }

      pendingToolUses.delete(toolCallId);
      const isEligibleForCollapse = options?.collapseContext && collapsibleToolResultIds.has(message.id);
      const shouldCompact = shouldMicrocompactToolResult(
        message,
        recentToolResultIds,
        options?.toolResultCharBudget ?? DEFAULT_TOOL_RESULT_CHAR_BUDGET
      );

      let content: string;
      if (isEligibleForCollapse) {
        collapsedToolCalls += 1;
        const targetHint = buildTargetHint(pendingToolUse);
        const preview = truncateText(getTranscriptToolResultText(message), 240);
        const isError =
          message.kind === "error" ||
          Boolean(getTranscriptMessageMetadata(message)?.is_error) ||
          Boolean(getTranscriptMessageMetadata(message)?.recovered);
        const status = isError ? "failed" : "completed";
        content = `<collapsed_tool_call tool="${pendingToolUse.toolName ?? "tool"}" ${targetHint ? `hint="${targetHint}" ` : ""}status="${status}">${preview}</collapsed_tool_call>`;
      } else if (shouldCompact) {
        compactedToolResults += 1;
        content = compactToolResultContent(message, pendingToolUse, DEFAULT_TOOL_RESULT_PREVIEW_CHARS);
      } else {
        content = getTranscriptToolResultText(message);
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
          mergeTextWithAttachmentSummary(getTranscriptMessageText(message) || null, message),
          false
        )
      });
      continue;
    }

    if (message.role === "system" || message.role === "user") {
      normalized.push({
        role: message.role,
        content: mergeTextWithAttachmentSummary(getTranscriptMessageText(message), message)
      });
    }
  }

  return {
    messages: normalized,
    droppedDuplicateToolUses,
    droppedOrphanToolResults,
    compactedToolResults,
    collapsedToolCalls,
    issues: options?.issues ?? []
  };
}
