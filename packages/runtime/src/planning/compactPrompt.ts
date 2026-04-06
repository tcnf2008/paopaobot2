import type { SessionCompactionSnapshot, TranscriptMessageSnapshot } from "@paopao/shared";
import type { QueryProtocolMessage } from "./prompt.ts";

const COMPACT_SYSTEM_PROMPT = [
  "You compress earlier session history into durable working context for a coding agent.",
  "Return plain text only.",
  "Write a concise but information-dense summary that preserves user intent, key files, tool outcomes, open issues, and current state.",
  "Do not mention that you are an AI model. Do not include markdown fences."
].join(" ");

function buildStructuredHints(input: SessionCompactionSnapshot["structuredSummary"]): string {
  return [
    `Facts: ${input.facts.join(" | ") || "(none)"}`,
    `Completed actions: ${input.completedActions.join(" | ") || "(none)"}`,
    `Open questions: ${input.openQuestions.join(" | ") || "(none)"}`,
    `Files touched: ${input.filesTouched.join(" | ") || "(none)"}`,
    `Task state: ${input.taskState.join(" | ") || "(none)"}`
  ].join("\n");
}

export function buildCompactSummaryPrompt(input: {
  messages: QueryProtocolMessage[];
  structuredSummary: SessionCompactionSnapshot["structuredSummary"];
  existingCompaction: SessionCompactionSnapshot | null;
}): QueryProtocolMessage[] {
  const messages: QueryProtocolMessage[] = [
    {
      role: "system",
      content: COMPACT_SYSTEM_PROMPT
    }
  ];

  if (input.existingCompaction) {
    messages.push({
      role: "user",
      content: [
        "Existing compacted context from earlier turns:",
        input.existingCompaction.summaryText
      ].join("\n\n")
    });
  }

  messages.push({
    role: "user",
    content: [
      "Structured hints extracted from the transcript slice:",
      buildStructuredHints(input.structuredSummary)
    ].join("\n\n")
  });

  messages.push(...input.messages);

  messages.push({
    role: "user",
    content: [
      "Summarize the earlier transcript slice for future model context.",
      "Include: user goals, decisions taken, files touched, tool outcomes, and unresolved issues.",
      "Keep it compact and continuation-oriented."
    ].join("\n")
  });

  return messages;
}

export function deriveFallbackCompactionSummary(messages: TranscriptMessageSnapshot[]): string {
  const normalized = messages.map((message) => {
    const header = `[${message.sequenceNo}] ${message.role}/${message.kind}`;
    const body = message.contentText.trim().replace(/\s+/g, " ").slice(0, 280);
    return `${header}: ${body}`;
  });

  return [
    "Earlier transcript summary:",
    ...normalized
  ].join("\n");
}
