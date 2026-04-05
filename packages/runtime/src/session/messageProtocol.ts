import type { TranscriptMessageSnapshot } from "@paopao/shared";
import type { QueryProtocolMessage } from "../planning/prompt.ts";
import {
  getToolCallId,
  getToolName,
  type TranscriptNormalizationIssue
} from "./transcriptProtocol.ts";

const DEFAULT_TOOL_RESULT_CHAR_BUDGET = 1_200;
const DEFAULT_RECENT_TOOL_RESULT_COUNT = 6;

export type TranscriptProtocolNormalization = {
  messages: QueryProtocolMessage[];
  droppedDuplicateToolUses: number;
  droppedOrphanToolResults: number;
  compactedToolResults: number;
  issues: TranscriptNormalizationIssue[];
};

function compactToolResultContent(
  message: TranscriptMessageSnapshot,
  maxChars: number
): string {
  const artifact = message.contentJson?.artifact;
  const artifactPath =
    artifact && typeof artifact === "object" && typeof artifact.path === "string"
      ? artifact.path
      : null;
  const preview = message.contentText.trim();

  const compactedPreview =
    preview.length <= maxChars ? preview : `${preview.slice(0, Math.max(0, maxChars - 1))}…`;

  return artifactPath
    ? `${compactedPreview}\n\n[tool result compacted; full output stored at ${artifactPath}]`
    : compactedPreview;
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
  const pendingToolUseIds = new Set<string>();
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
      pendingToolUseIds.add(toolCallId);
      normalized.push({
        role: "assistant",
        content: message.contentText || null,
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
      if (!toolCallId || !pendingToolUseIds.has(toolCallId)) {
        droppedOrphanToolResults += 1;
        continue;
      }

      pendingToolUseIds.delete(toolCallId);
      const shouldCompact =
        !recentToolResultIds.has(message.id) &&
        message.contentText.length > (options?.toolResultCharBudget ?? DEFAULT_TOOL_RESULT_CHAR_BUDGET);
      const content = shouldCompact
        ? compactToolResultContent(
            message,
            options?.toolResultCharBudget ?? DEFAULT_TOOL_RESULT_CHAR_BUDGET
          )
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
        content: message.contentText || null
      });
      continue;
    }

    if (message.role === "system" || message.role === "user") {
      normalized.push({
        role: message.role,
        content: message.contentText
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
