import type { TranscriptMessageSnapshot } from "@paopao/shared";
import type { QueryProtocolMessage } from "../planning/prompt.ts";

function getToolCallId(message: TranscriptMessageSnapshot): string | null {
  return typeof message.contentJson?.toolCallId === "string" ? message.contentJson.toolCallId : null;
}

function getToolName(message: TranscriptMessageSnapshot): string | null {
  return typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : null;
}

export type TranscriptProtocolNormalization = {
  messages: QueryProtocolMessage[];
  droppedDuplicateToolUses: number;
  droppedOrphanToolResults: number;
};

export function normalizeTranscriptForModel(
  messages: TranscriptMessageSnapshot[]
): TranscriptProtocolNormalization {
  const normalized: QueryProtocolMessage[] = [];
  const seenToolUseIds = new Set<string>();
  const pendingToolUseIds = new Set<string>();
  let droppedDuplicateToolUses = 0;
  let droppedOrphanToolResults = 0;

  for (const message of messages) {
    if (message.role === "assistant" && message.kind === "tool_use") {
      const toolName = getToolName(message);
      const toolCallId = getToolCallId(message) ?? message.id;
      if (!toolName) {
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
      const toolCallId = getToolCallId(message) ?? message.id;
      if (!pendingToolUseIds.has(toolCallId)) {
        droppedOrphanToolResults += 1;
        continue;
      }

      pendingToolUseIds.delete(toolCallId);
      normalized.push({
        role: "tool",
        tool_call_id: toolCallId,
        content: message.contentText
      });
      continue;
    }

    if (message.role === "assistant") {
      normalized.push({
        role: "assistant",
        content: message.contentText
      });
      continue;
    }

    normalized.push({
      role: message.role,
      content: message.contentText
    });
  }

  return {
    messages: normalized,
    droppedDuplicateToolUses,
    droppedOrphanToolResults
  };
}
