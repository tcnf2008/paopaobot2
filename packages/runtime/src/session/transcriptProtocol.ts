import type {
  TranscriptMessageSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import { TranscriptStore } from "../persistence/TranscriptStore.ts";

function getToolCallId(message: TranscriptMessageSnapshot): string | null {
  return typeof message.contentJson?.toolCallId === "string" ? message.contentJson.toolCallId : null;
}

function getToolName(message: TranscriptMessageSnapshot): string | null {
  return typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : null;
}

export function findUnpairedToolUses(
  messages: TranscriptMessageSnapshot[]
): TranscriptMessageSnapshot[] {
  const pending = new Map<string, TranscriptMessageSnapshot>();

  for (const message of messages) {
    if (message.role === "assistant" && message.kind === "tool_use") {
      const toolCallId = getToolCallId(message);
      if (toolCallId) {
        pending.set(toolCallId, message);
      }
      continue;
    }

    if (message.role === "tool") {
      const toolCallId = getToolCallId(message);
      if (toolCallId) {
        pending.delete(toolCallId);
      }
    }
  }

  return [...pending.values()];
}

export function repairTranscriptToolPairing(
  transcriptStore: TranscriptStore,
  workspace: WorkspaceSnapshot,
  sessionId: string,
  messages: TranscriptMessageSnapshot[]
): TranscriptMessageSnapshot[] {
  const unpaired = findUnpairedToolUses(messages);
  const repaired: TranscriptMessageSnapshot[] = [];

  for (const message of unpaired) {
    const toolCallId = getToolCallId(message);
    if (!toolCallId) {
      continue;
    }

    repaired.push(
      transcriptStore.appendMessage(workspace.rootPath, sessionId, {
        role: "tool",
        kind: "error",
        contentText:
          "Recovered missing tool result. Treat the previous tool call as failed and continue from the transcript state that already exists.",
        contentJson: {
          toolCallId,
          toolName: getToolName(message),
          recovered: true,
          recoverySourceMessageId: message.id
        }
      })
    );
  }

  return repaired;
}
