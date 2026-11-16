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

  const userSections: string[] = [];
  if (input.existingCompaction) {
    userSections.push(
      [
        "【上一阶段已有长期摘要】：",
        input.existingCompaction.summaryText,
        "",
        "【重总结任务说明】：",
        "本次需要执行【二阶重总结】。请将上述已有的长期摘要与下方最新被压缩的一批历史进展融合成一份单一、自包含、全局紧凑的最新摘要。",
        "要求：",
        "1. 淘汰已经被后续行动推翻的早期临时猜测和过渡态报错；",
        "2. 深度合并并保留确定的项目事实、关键文件变动、最终工具结果与当前未完成的目标；",
        "3. 整体篇幅严格控制在 2000 tokens 以内，信息密度高，禁止无意义寒暄或重复拼接。"
      ].join("\n")
    );
  }

  userSections.push(
    [
      "从这段 transcript 中提取的结构化提示：",
      buildStructuredHints(input.structuredSummary)
    ].join("\n\n")
  );

  messages.push({
    role: "user",
    content: userSections.join("\n\n---\n\n")
  });

  messages.push(...input.messages);

  messages.push({
    role: "user",
    content: [
      input.existingCompaction
        ? "请将以上已有长期摘要与本段历史进展融合成一份统一的二阶长期摘要（保持在 2000 tokens 内，紧凑精炼，便于后续继续推进）。"
        : "请为后续模型上下文总结这段更早的 transcript。需要包含：用户目标、已做决策、涉及文件、工具结果、重要的 Web 来源，以及未解决问题。保持紧凑，并且便于后续继续推进。"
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
