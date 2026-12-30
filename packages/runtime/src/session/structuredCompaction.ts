import {
  getTranscriptMessageMetadata, getTranscriptToolCallId, getTranscriptToolName,
  getTranscriptToolResultBlock, getTranscriptToolResultText,
  type CompactionAction, type TranscriptMessageSnapshot as Message
} from "@paopao/shared";

// Both session memory and the compaction summarizer can supply the current list.
// An explicitly empty section clears stale questions from previous snapshots.
export function readOpenQuestions(summary: string): string[] | undefined {
  const section = summary.split(/^# Open Questions[ \t]*\r?$/m)[1];
  if (section === undefined) return undefined;
  return section.split(/^# /m)[0]!.split(/\r?\n/)
    .map(line => line.replace(/^\s*[-*]\s*/, "").trim().slice(0, 220))
    .filter(line => line && !/^(?:none(?: yet)?|无)[.。]?$/i.test(line))
    .slice(0, 8);
}

function outcome(m: Message): CompactionAction["status"] {
  const meta = getTranscriptMessageMetadata(m);
  const value = meta?.llmContent as Record<string, unknown> | undefined;
  if (meta?.recovered || meta?.skipped || meta?.requiresAction || meta?.code === "tool_timeout") return "unknown";
  if (meta?.cancelled || meta?.code === "tool_cancelled" || value?.interrupted || value?.status === "cancelled") return "cancelled";
  if (m.kind === "error" || getTranscriptToolResultBlock(m)?.is_error || value?.is_error ||
      value?.status === "failed" || (value?.is_error == null && typeof value?.exit_code === "number" && value.exit_code !== 0)) return "failed";
  if (value?.background_task_id || value?.status === "running" || value?.status === "blocked") return "unknown";
  return "succeeded";
}

export function collectActions(messages: Message[]) {
  const calls = new Map<string, Message>();
  const actions: CompactionAction[] = [];
  function record(call: Message, result?: Message) {
    const m = result ?? call;
    const toolName = getTranscriptToolName(call) ?? "tool";
    if (toolName === "ContextRead" || toolName === "ContextSearch") return;
    const artifact = getTranscriptMessageMetadata(m)?.artifact as { artifactId?: string } | undefined;
    actions.push({
      toolName, status: result ? outcome(result) : "unknown",
      description: result ? getTranscriptToolResultText(result).slice(0, 160).replace(/\s+/g, " ") : "缺少结果",
      evidence: { sequenceNo: m.sequenceNo, messageId: m.id, toolCallId: getTranscriptToolCallId(call)!,
        artifactId: artifact?.artifactId }
    });
  }
  for (const m of messages) {
    const id = getTranscriptToolCallId(m);
    if (!id) continue;
    if (m.kind === "tool_use") calls.set(id, m);
    else if (m.kind === "tool_result" || m.kind === "error") {
      const call = calls.get(id);
      if (call) record(call, m);
      calls.delete(id);
    }
  }
  for (const call of calls.values()) record(call);
  return actions.sort((a,b) => a.evidence.sequenceNo - b.evidence.sequenceNo).slice(-12);
}

export function describeAction(a: CompactionAction) {
  return `[#${a.evidence.sequenceNo}] ${a.toolName} ${a.status} ${a.description}`;
}
