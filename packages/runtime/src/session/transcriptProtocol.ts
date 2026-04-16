import {
  getTranscriptMessageMetadata,
  getTranscriptToolCallId,
  getTranscriptToolName
} from "@paopao/shared";
import type { TranscriptMessageSnapshot, WorkspaceSnapshot } from "@paopao/shared";
import type { TranscriptStore } from "../persistence/TranscriptStore.ts";

export type TranscriptNormalizationIssueCode =
  | "unpaired_tool_use"
  | "orphan_tool_result"
  | "assistant_whitespace_only"
  | "assistant_tool_use_missing_name"
  | "assistant_tool_use_missing_call_id"
  | "attachment_without_payload";

export type TranscriptNormalizationIssue = {
  code: TranscriptNormalizationIssueCode;
  message: string;
  count: number;
};

export type TranscriptRepairResult = {
  appendedMessages: TranscriptMessageSnapshot[];
  runtimeMessages: TranscriptMessageSnapshot[];
  issues: TranscriptNormalizationIssue[];
  hadTrailingUserMessage: boolean;
};

export function getToolCallId(message: TranscriptMessageSnapshot): string | null {
  return getTranscriptToolCallId(message);
}

export function getToolName(message: TranscriptMessageSnapshot): string | null {
  return getTranscriptToolName(message);
}

function isWhitespaceOnlyAssistantMessage(message: TranscriptMessageSnapshot): boolean {
  return (
    message.role === "assistant" &&
    ["text", "status"].includes(message.kind) &&
    !message.contentText.trim()
  );
}

function isMalformedToolUse(message: TranscriptMessageSnapshot): TranscriptNormalizationIssueCode | null {
  if (message.role !== "assistant" || message.kind !== "tool_use") {
    return null;
  }

  if (!getToolName(message)) {
    return "assistant_tool_use_missing_name";
  }

  if (!getToolCallId(message)) {
    return "assistant_tool_use_missing_call_id";
  }

  return null;
}

function isAttachmentWithoutPayload(message: TranscriptMessageSnapshot): boolean {
  return (
    message.role === "attachment" &&
    message.kind === "attachment" &&
    !message.contentText.trim() &&
    !getTranscriptMessageMetadata(message)
  );
}

function buildIssueSummary(
  counts: Map<TranscriptNormalizationIssueCode, number>
): TranscriptNormalizationIssue[] {
  const labels: Record<TranscriptNormalizationIssueCode, string> = {
    unpaired_tool_use: "Recovered missing tool results left behind by interrupted tool calls.",
    orphan_tool_result: "Dropped orphaned tool results that no longer match a tool call.",
    assistant_whitespace_only: "Dropped assistant messages that only contained whitespace.",
    assistant_tool_use_missing_name: "Dropped tool calls that were missing a tool name.",
    assistant_tool_use_missing_call_id: "Dropped tool calls that were missing a tool call id.",
    attachment_without_payload: "Dropped attachment placeholders that had no payload."
  };

  return [...counts.entries()].map(([code, count]) => ({
    code,
    count,
    message: labels[code]
  }));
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

    if (message.role === "tool" || message.kind === "tool_result" || message.kind === "error") {
      const toolCallId = getToolCallId(message);
      if (toolCallId) {
        pending.delete(toolCallId);
      }
    }
  }

  return [...pending.values()];
}

function appendRecoveredToolResults(
  transcriptStore: TranscriptStore | null,
  workspace: WorkspaceSnapshot | null,
  sessionId: string,
  messages: TranscriptMessageSnapshot[]
): TranscriptMessageSnapshot[] {
  if (!transcriptStore || !workspace) {
    return [];
  }

  const repaired: TranscriptMessageSnapshot[] = [];
  for (const message of findUnpairedToolUses(messages)) {
    const toolCallId = getToolCallId(message);
    if (!toolCallId) {
      continue;
    }

    const alreadyRecovered = messages.some(
      (entry) =>
        (entry.role === "tool" || entry.kind === "error" || entry.kind === "tool_result") &&
        entry.kind === "error" &&
        getToolCallId(entry) === toolCallId &&
        getTranscriptMessageMetadata(entry)?.recovered === true
    );
    if (alreadyRecovered) {
      continue;
    }

    repaired.push(
      transcriptStore.appendMessage(workspace.rootPath, sessionId, {
        role: "user",
        kind: "error",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolCallId,
            tool_name: getToolName(message),
            content:
              "Recovered missing tool result. Treat the previous tool call as failed and continue from the transcript state that already exists.",
            is_error: true
          }
        ],
        contentText:
          "Recovered missing tool result. Treat the previous tool call as failed and continue from the transcript state that already exists.",
        metadata: {
          toolCallId,
          toolName: getToolName(message),
          recovered: true,
          recoverySourceMessageId: message.id
        },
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

function normalizeRuntimeMessages(
  messages: TranscriptMessageSnapshot[],
  issueCounts: Map<TranscriptNormalizationIssueCode, number>
): TranscriptMessageSnapshot[] {
  const normalized: TranscriptMessageSnapshot[] = [];
  const seenToolUseIds = new Set<string>();
  const pendingToolUseIds = new Set<string>();

  for (const message of messages) {
    if (isWhitespaceOnlyAssistantMessage(message)) {
      issueCounts.set(
        "assistant_whitespace_only",
        (issueCounts.get("assistant_whitespace_only") ?? 0) + 1
      );
      continue;
    }

    const malformedToolUseReason = isMalformedToolUse(message);
    if (malformedToolUseReason) {
      issueCounts.set(
        malformedToolUseReason,
        (issueCounts.get(malformedToolUseReason) ?? 0) + 1
      );
      continue;
    }

    if (isAttachmentWithoutPayload(message)) {
      issueCounts.set(
        "attachment_without_payload",
        (issueCounts.get("attachment_without_payload") ?? 0) + 1
      );
      continue;
    }

    if (message.role === "assistant" && message.kind === "tool_use") {
      const toolCallId = getToolCallId(message);
      if (!toolCallId) {
        continue;
      }
      if (seenToolUseIds.has(toolCallId)) {
        continue;
      }
      seenToolUseIds.add(toolCallId);
      pendingToolUseIds.add(toolCallId);
      normalized.push(message);
      continue;
    }

    if (message.role === "tool" || message.kind === "tool_result" || message.kind === "error") {
      const toolCallId = getToolCallId(message);
      if (!toolCallId || !pendingToolUseIds.has(toolCallId)) {
        issueCounts.set(
          "orphan_tool_result",
          (issueCounts.get("orphan_tool_result") ?? 0) + 1
        );
        continue;
      }

      pendingToolUseIds.delete(toolCallId);
      normalized.push(message);
      continue;
    }

    normalized.push(message);
  }

  return normalized;
}

export function repairTranscriptForRuntime(input: {
  transcriptStore?: TranscriptStore;
  workspace?: WorkspaceSnapshot;
  sessionId: string;
  messages: TranscriptMessageSnapshot[];
}): TranscriptRepairResult {
  const issueCounts = new Map<TranscriptNormalizationIssueCode, number>();
  const appendedMessages = appendRecoveredToolResults(
    input.transcriptStore ?? null,
    input.workspace ?? null,
    input.sessionId,
    input.messages
  );

  if (appendedMessages.length > 0) {
    issueCounts.set("unpaired_tool_use", appendedMessages.length);
  }

  const baseMessages =
    appendedMessages.length > 0 ? [...input.messages, ...appendedMessages] : input.messages;
  const runtimeMessages = normalizeRuntimeMessages(baseMessages, issueCounts);
  const lastRelevant = [...runtimeMessages]
    .reverse()
    .find((message) => message.kind !== "progress");

  return {
    appendedMessages,
    runtimeMessages,
    issues: buildIssueSummary(issueCounts),
    hadTrailingUserMessage: lastRelevant?.role === "user" && lastRelevant?.kind === "text"
  };
}

export function repairTranscriptToolPairing(
  transcriptStore: TranscriptStore,
  workspace: WorkspaceSnapshot,
  sessionId: string,
  messages: TranscriptMessageSnapshot[]
): TranscriptMessageSnapshot[] {
  return appendRecoveredToolResults(transcriptStore, workspace, sessionId, messages);
}
