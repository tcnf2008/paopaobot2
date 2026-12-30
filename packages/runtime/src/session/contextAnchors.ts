import { getTranscriptMessageText, type ContextAnchor, type TranscriptMessageSnapshot } from "@paopao/shared";
import { isUserText } from "./contextHistory.ts";
import { estimateTextTokens } from "./tokenBudget.ts";

// The optional trailer shares the existing summary request. Treat all generated quotes as untrusted.
export function parseSummary(text: string) {
  const marker = "\nANCHORS_JSON:";
  const index = text.lastIndexOf(marker);
  const quotes: unknown[] = [];
  if (index <= 0) return { text, quotes };
  try {
    const data = JSON.parse(text.slice(index + marker.length));
    if (Array.isArray(data)) quotes.push(...data.slice(0, 12));
  } catch { /* Keep the prose even if the model ran out of tokens. */ }
  return { text: text.slice(0, index).trim(), quotes };
}

export function buildAnchors(messages: TranscriptMessageSnapshot[], previous: ContextAnchor[],
  quotes: unknown[], windowTokens: number): ContextAnchor[] {
  const users = messages.filter(isUserText);
  const candidates: ContextAnchor[] = [];
  const byId = new Map(users.map(m => [m.id, m]));
  const add = (m: TranscriptMessageSnapshot, content: string, kind: ContextAnchor["kind"]) => {
    if (content.trim()) candidates.push({ sourceMessageId: m.id, sourceSequenceNo: m.sequenceNo, content, kind });
  };
  for (const old of previous) {
    const m = byId.get(old.sourceMessageId);
    if (m && m.sequenceNo === old.sourceSequenceNo && getTranscriptMessageText(m).includes(old.content)) {
      add(m, old.content, old.kind);
    }
  }
  for (const m of users) {
    const text = getTranscriptMessageText(m).trim();
    add(m, text.slice(0, 480), "objective");
    if (text.length > 480) add(m, text.slice(Math.max(480, text.length - 320)), "objective");
    for (const part of text.split(/[。！？；\n]/)) {
      const match = /不要|禁止|必须|不得|仅限|只读|先别|改为|更正|确认|撤销|取消|开始实施|\b(?:must|never|do not)\b/i.exec(part);
      if (!match) continue;
      const start = Math.max(0, match.index - 80);
      add(m, part.slice(start, start + 320).trim(),
        /更正|撤销|取消|改为/.test(part) ? "correction" : /确认|开始实施/.test(part) ? "decision" : "constraint");
    }
  }
  for (const item of quotes) {
    if (!item || typeof item !== "object") continue;
    const { content, kind } = item as Partial<ContextAnchor>;
    if (!kind || !["constraint", "correction", "decision"].includes(kind) ||
        typeof content !== "string" || !content.trim() || content.length > 320) continue;
    const sources = users.filter(m => getTranscriptMessageText(m).includes(content));
    if (sources.length === 1) add(sources[0]!, content, kind);
  }

  // Rebuild from the durable prefix so V3 upgrades and truncated sessions use the same rules.
  const selected: ContextAnchor[] = [];
  let budget = Math.min(3000, Math.floor(windowTokens * 0.1));
  const priority = (a: ContextAnchor) => a.sourceMessageId === users.at(-1)?.id ? 3 :
    a.kind !== "objective" ? 2 : a.sourceMessageId === users[0]?.id ? 1 : 0;
  candidates.sort((a,b) => priority(b) - priority(a) || b.sourceSequenceNo - a.sourceSequenceNo);
  for (const a of candidates) {
    const cost = estimateTextTokens(a.content) + 12;
    if (cost > budget || selected.some(s => s.sourceMessageId === a.sourceMessageId && s.content.includes(a.content))) continue;
    selected.push(a);
    budget -= cost;
  }
  // Only supersede an explicit pause on implementation. Preserve ambiguous changes in chronological order.
  for (const a of selected) {
    const original = byId.get(a.sourceMessageId)!;
    const clauses = getTranscriptMessageText(original).split(/[，,。！\s]+/).filter(Boolean);
    if (!clauses.length || !clauses.every(c => /^(?:先|暂时)?(?:只做?分析|(?:不要|别)(?:修改|改动?)代码|仅分析|只读)$/.test(c))) continue;
    a.supersededBy = users.find(b => b.sequenceNo > a.sourceSequenceNo &&
      /^(?:方案没问题[，,]|确认[，,]?)?(?:请)?(?:现在)?(?:可以)?(?:开始|直接)(?:实施|开发|修改代码|实现|编码)[。！]?$/.test(getTranscriptMessageText(b).trim()))?.id;
  }
  return selected.sort((a,b) => a.sourceSequenceNo - b.sourceSequenceNo);
}
