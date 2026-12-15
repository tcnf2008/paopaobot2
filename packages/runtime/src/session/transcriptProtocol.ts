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
      transcriptStore.appendMessage(workspace.id, sessionId, {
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

export type SafeCompactionBoundary = {
  cutoffIndex: number;
  safe: boolean;
  reason: string;
};

export function isToolResultMessage(msg: TranscriptMessageSnapshot): boolean {
  return (
    msg.role === "tool" ||
    msg.kind === "tool_result" ||
    (msg.kind === "error" && Boolean(getToolCallId(msg)))
  );
}

/**
 * 校验在 cutoffIndex 处切分消息列表是否满足 tool call 的原子配对与 Turn 完整性
 * 压缩区：messages.slice(0, cutoffIndex)
 * 保留区：messages.slice(cutoffIndex)
 */
export function isSafeCompactionCutoff(
  messages: TranscriptMessageSnapshot[],
  cutoffIndex: number
): { safe: boolean; reason: string } {
  if (cutoffIndex <= 0 || cutoffIndex >= messages.length) {
    return { safe: false, reason: "cutoff_out_of_bounds" };
  }

  const retainedFirst = messages[cutoffIndex];
  // 保留区开头不能是 tool_result 或包含 toolCallId 的 error 消息
  if (isToolResultMessage(retainedFirst)) {
    return { safe: false, reason: "retained_starts_with_tool_result" };
  }

  const compactedLast = messages[cutoffIndex - 1];
  // 压缩区末尾不能是未闭合的 tool_use
  if (compactedLast.role === "assistant" && compactedLast.kind === "tool_use") {
    return { safe: false, reason: "compacted_ends_with_tool_use" };
  }

  // 配对原子性检查：
  // 压缩区收集所有 tool_use id 与 tool_result id
  const compactedUses = new Set<string>();
  const compactedResults = new Set<string>();
  for (let i = 0; i < cutoffIndex; i += 1) {
    const msg = messages[i];
    if (msg.role === "assistant" && msg.kind === "tool_use") {
      const callId = getToolCallId(msg);
      if (callId) compactedUses.add(callId);
    } else if (isToolResultMessage(msg)) {
      const callId = getToolCallId(msg);
      if (callId) compactedResults.add(callId);
    }
  }

  // 压缩区内部的每一个 tool_use，其对应的 tool_result 必须也在压缩区内
  for (const callId of compactedUses) {
    if (!compactedResults.has(callId)) {
      return { safe: false, reason: `unpaired_tool_use_across_boundary:${callId}` };
    }
  }

  // 保留区中出现的每一个 tool_result，其对应的 tool_use 绝对不能在压缩区！
  for (let i = cutoffIndex; i < messages.length; i += 1) {
    const msg = messages[i];
    if (isToolResultMessage(msg)) {
      const callId = getToolCallId(msg);
      if (callId && compactedUses.has(callId)) {
        return { safe: false, reason: `orphan_tool_result_across_boundary:${callId}` };
      }
    }
  }

  return { safe: true, reason: "safe" };
}

/**
 * 线性预计算所有跨越边界的非法区间，以 O(N) 复杂度高效寻找安全切点
 */
function buildCompactionSafetyMap(messages: TranscriptMessageSnapshot[]): {
  isCutoffAllowed: boolean[];
} {
  const len = messages.length;
  // diff 差分数组用于标记跨边界非法区间 [start, end]
  const diff = new Int32Array(len + 2);

  const toolUseIndices = new Map<string, number>();
  const toolResultIndices = new Map<string, number>();

  for (let i = 0; i < len; i += 1) {
    const msg = messages[i];
    if (msg.role === "assistant" && msg.kind === "tool_use") {
      const callId = getToolCallId(msg);
      if (callId && !toolUseIndices.has(callId)) {
        toolUseIndices.set(callId, i);
      }
    } else if (isToolResultMessage(msg)) {
      const callId = getToolCallId(msg);
      if (callId) {
        // 始终记录最后一次出现的索引，确保加锁闭合到该 tool call 的最终边界
        toolResultIndices.set(callId, i);
      }
    }
  }

  // 对每个 tool call 判定禁止切分区间 (useIndex, resultIndex]
  for (const [callId, useIndex] of toolUseIndices.entries()) {
    const resultIndex = toolResultIndices.get(callId);
    if (resultIndex === undefined) {
      // 未闭合的 tool_use，切点不可在其后
      const start = useIndex + 1;
      const end = len;
      if (start <= end) {
        diff[start] += 1;
        diff[end + 1] -= 1;
      }
    } else if (useIndex < resultIndex) {
      // 正常配对的 tool call：切点不能落在二者之间
      const start = useIndex + 1;
      const end = resultIndex;
      if (start <= end) {
        diff[start] += 1;
        diff[end + 1] -= 1;
      }
    }
  }

  // 孤立 tool_result（无对应 tool_use），切点不能在其前或等于它
  for (const [callId, resultIndex] of toolResultIndices.entries()) {
    if (!toolUseIndices.has(callId)) {
      const start = 1;
      const end = resultIndex;
      if (start <= end) {
        diff[start] += 1;
        diff[end + 1] -= 1;
      }
    }
  }

  const isCutoffAllowed = new Array<boolean>(len + 1).fill(true);
  let activeLocks = 0;
  for (let i = 1; i < len; i += 1) {
    activeLocks += diff[i];
    if (activeLocks > 0) {
      isCutoffAllowed[i] = false;
    }
    // 保留区开头不能是 tool_result
    if (isToolResultMessage(messages[i])) {
      isCutoffAllowed[i] = false;
    }
    // 压缩区末尾不能是未闭合 tool_use
    if (messages[i - 1].role === "assistant" && messages[i - 1].kind === "tool_use") {
      isCutoffAllowed[i] = false;
    }
  }

  return { isCutoffAllowed };
}

export function findSafeCompactionBoundary(
  messages: TranscriptMessageSnapshot[],
  desiredRetainCount: number = 10
): SafeCompactionBoundary {
  if (messages.length <= desiredRetainCount) {
    return {
      cutoffIndex: 0,
      safe: true,
      reason: "messages_within_retain_count"
    };
  }

  const targetIndex = Math.max(1, messages.length - desiredRetainCount);
  const { isCutoffAllowed } = buildCompactionSafetyMap(messages);

  // 优先级 1：自 targetIndex 向前线性回溯，优先寻找干净的 User 文本轮次边界。
  // 限制最大回溯下界（至少压缩掉目标切点前 50% 的消息），避免长工具链场景回退到很久以前的
  // 用户消息，导致只压缩了极少旧消息而把大量上下文留在保留区。
  const minUserBoundaryIndex = Math.max(1, Math.ceil(targetIndex * 0.5));
  for (let i = targetIndex; i >= minUserBoundaryIndex; i -= 1) {
    if (!isCutoffAllowed[i]) {
      continue;
    }
    const msg = messages[i];
    if (msg.role === "user" && msg.kind === "text" && !isToolResultMessage(msg)) {
      return {
        cutoffIndex: i,
        safe: true,
        reason: "aligned_user_turn_boundary"
      };
    }
  }

  // 优先级 2：长程单指令任务（无中间 User 文本轮次）：切在最近已闭合的工具步边界
  for (let i = targetIndex; i >= 1; i -= 1) {
    if (isCutoffAllowed[i]) {
      return {
        cutoffIndex: i,
        safe: true,
        reason: "aligned_tool_step_boundary"
      };
    }
  }

  // 优先级 3：若向前无合适切点，自 targetIndex 向后寻找最近合法的边界
  for (let i = targetIndex + 1; i < messages.length; i += 1) {
    if (isCutoffAllowed[i]) {
      const msg = messages[i];
      const isUserTurn = msg.role === "user" && msg.kind === "text" && !isToolResultMessage(msg);
      return {
        cutoffIndex: i,
        safe: true,
        reason: isUserTurn ? "safe_forward_user_turn_boundary" : "safe_forward_boundary"
      };
    }
  }

  // 优先级 4：若无任何安全切点，返回 0（不切）
  return {
    cutoffIndex: 0,
    safe: false,
    reason: "no_safe_boundary_found"
  };
}
