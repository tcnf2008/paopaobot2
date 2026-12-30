import {
  getTranscriptMessageMetadata, getTranscriptMessageText, getTranscriptToolName,
  getTranscriptToolResultBlock, getTranscriptToolResultText,
  type TranscriptMessageSnapshot as Message
} from "@paopao/shared";
import type { ToolExecutionContext } from "../tooling/types.ts";

export function isUserText(m: Message) {
  return m.role === "user" && m.kind === "text" && !getTranscriptToolResultBlock(m);
}

function publicEntry(m: Message) {
  if (!["tool_result", "error", "text"].includes(m.kind) || m.role === "system") return;
  const toolName = getTranscriptToolName(m);
  if (toolName === "ContextRead" || toolName === "ContextSearch") return;
  const tool = m.kind !== "text" && getTranscriptToolResultBlock(m);
  if (!tool && !isUserText(m) && !(m.role === "assistant" && m.kind === "text")) return;
  const content = tool ? getTranscriptToolResultText(m) : getTranscriptMessageText(m);
  if (!content) return;
  const metadata = getTranscriptMessageMetadata(m);
  const artifact = metadata?.artifact as { artifactId?: string } | undefined;
  return { sequenceNo: m.sequenceNo, messageId: m.id, role: tool ? "tool" : m.role,
    toolName: toolName ?? undefined, artifactId: artifact?.artifactId,
    sourceTruncated: metadata?.budgetTruncated === true || undefined, content };
}

type History = Pick<ToolExecutionContext, "sessionId" | "transcriptMessages">;

export type SearchInput = {
  query: string; role?: string; toolName?: string; beforeSequenceNo?: number;
  afterSequenceNo?: number; limit?: number;
};

export function searchHistory(context: History, input: SearchInput) {
  const messages = context.transcriptMessages ?? [];
  const terms = input.query.trim().toLowerCase().split(/\s+/);
  if (input.query.length > 512 || !terms[0] || terms.length > 16) throw new Error("Provide 1–16 search terms.");
  const matches = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (!context.sessionId || m.sessionId !== context.sessionId ||
        m.sequenceNo >= (input.beforeSequenceNo ?? Infinity) ||
        m.sequenceNo <= (input.afterSequenceNo ?? 0)) continue;
    const entry = publicEntry(m);
    if (!entry || (input.role && input.role !== entry.role) ||
        (input.toolName && input.toolName !== entry.toolName)) continue;
    const { content, ...ref } = entry;
    const lower = content.toLowerCase();
    if (!terms.every(term => lower.includes(term))) continue;
    if (matches.length >= Math.min(input.limit ?? 5, 20)) {
      return { matches, nextBeforeSequenceNo: matches.at(-1)?.sequenceNo };
    }
    const start = Math.max(0, lower.indexOf(terms[0]!) - 80);
    matches.push({ ...ref, snippet: content.slice(start, start + 240), offset: start });
  }
  return { matches };
}

export function readHistory(context: History, sequenceNo: number, offset = 0, limit = 4000, messageId?: string) {
  const m = context.transcriptMessages?.find(item => context.sessionId && item.sessionId === context.sessionId &&
    item.sequenceNo === sequenceNo && (!messageId || item.id === messageId));
  const entry = m && publicEntry(m);
  if (!entry) throw new Error("History entry unavailable in this session.");
  const end = offset + Math.min(limit, 8000);
  const truncated = end < entry.content.length;
  return { ...entry, content: entry.content.slice(offset, end), truncated, nextOffset: truncated ? end : undefined };
}
