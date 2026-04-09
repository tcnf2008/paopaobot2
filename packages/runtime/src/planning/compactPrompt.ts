import type { SessionCompactionSnapshot, TranscriptMessageSnapshot } from "@paopao/shared";
import type { QueryProtocolMessage } from "./prompt.ts";

const COMPACT_SYSTEM_PROMPT = [
  "你要把更早的 session 历史压缩成供编码代理继续工作的持久上下文。",
  "只返回纯文本。",
  "写出简洁但信息密度高的摘要，保留用户意图、关键文件、工具结果、未解决问题和当前状态。",
  "如果 transcript 中使用了 WebSearch 或 WebFetch，要保留具体查询词、URL、来源标题/域名、各来源证明了什么，以及仍然重要的时效性说明或日期。",
  "不要提及你是 AI 模型。不要输出 markdown code fence。"
].join(" ");

function buildStructuredHints(input: SessionCompactionSnapshot["structuredSummary"]): string {
  return [
    `事实：${input.facts.join(" | ") || "(无)"}`,
    `已完成动作：${input.completedActions.join(" | ") || "(无)"}`,
    `未解决问题：${input.openQuestions.join(" | ") || "(无)"}`,
    `涉及文件：${input.filesTouched.join(" | ") || "(无)"}`,
    `任务状态：${input.taskState.join(" | ") || "(无)"}`,
    `使用过的 skills：${input.skillsUsed.join(" | ") || "(无)"}`,
    `skill 约束：${input.skillConstraints.join(" | ") || "(无)"}`,
    `已加载 skill 资源：${input.skillResourcesLoaded.join(" | ") || "(无)"}`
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
        "更早轮次已有的 compact 上下文：",
        input.existingCompaction.summaryText
      ].join("\n\n")
    });
  }

  messages.push({
    role: "user",
    content: [
      "从这段 transcript 中提取的结构化提示：",
      buildStructuredHints(input.structuredSummary)
    ].join("\n\n")
  });

  messages.push(...input.messages);

  messages.push({
    role: "user",
    content: [
      "请为后续模型上下文总结这段更早的 transcript。",
      "需要包含：用户目标、已做决策、涉及文件、工具结果、重要的 Web 来源，以及未解决问题。",
      "保持紧凑，并且便于后续继续推进。"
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
    "更早的 transcript 摘要：",
    ...normalized
  ].join("\n");
}
