import type { QueryProtocolMessage } from "./prompt.ts";
import type { MemoryProposal } from "../memory/types.ts";

type MemoryExtractionTarget =
  | { scope: "project" }
  | { scope: "agent"; agentType: string; whenToUse?: string }
  | { scope: "user" }
  | { scope: "global" };

function buildMemoryExtractionSystemPrompt(target: MemoryExtractionTarget): string {
  const base = [
    "你要为软件代理抽取持久 memory。",
    "只返回符合要求 schema 的 JSON。",
    "不要保存临时任务进展、一次性的命令输出、短期错误、secret、凭据，或那些从源文件里已经显而易见的信息。"
  ];

  if (target.scope === "agent") {
    return [
      ...base,
      `目标 memory 范围：agent:${target.agentType}。`,
      target.whenToUse ? `Agent 目的：${target.whenToUse}` : null,
      "只保存该 agent 类型可复用的操作经验：有效的搜索或编辑策略、该 agent 需要的项目工作流提示、会改变该 agent 未来行为的用户反馈，或该 agent 反复需要的持久引用信息。",
      "不要保存一般性的项目事实，除非它们能直接帮助该 agent 类型下次更好地工作。"
    ].filter(Boolean).join(" ");
  }

  if (target.scope === "user") {
    return [
      ...base,
      "目标 memory 范围：user。",
      "只保存持久的用户偏好、沟通风格、关于 assistant 行为的重复反馈，或稳定的用户工作习惯。",
      "不要保存任务细节、推断出来的个人属性，或只适用于当前请求的一次性指令。"
    ].join(" ");
  }

  if (target.scope === "global") {
    return [
      ...base,
      "目标 memory 范围：global。",
      "只保存应跨项目、跨用户生效的高稳定性应用级规则。",
      "谨慎使用这个范围；除非 transcript 明确提供了全局策略，否则优先返回空的 proposals 数组。"
    ].join(" ");
  }

  return [
    ...base,
    "目标 memory 范围：project。",
    "只保存跨 session 仍稳定的信息：项目约定、用户偏好、重复反馈或持久引用信息。",
    "持久引用信息可以包含项目反复依赖的权威外部文档、规范或 URL，但前提是它们在未来 session 里仍很可能有用。"
  ].join(" ");
}

export function buildMemoryExtractionPrompt(input: {
  messages: QueryProtocolMessage[];
  existingManifest: string;
  target?: MemoryExtractionTarget;
}): QueryProtocolMessage[] {
  const target = input.target ?? { scope: "project" };
  return [
    {
      role: "system",
      content: buildMemoryExtractionSystemPrompt(target)
    },
    {
      role: "user",
      content: [
        "现有 memory manifest：",
        input.existingManifest || "(无)",
        "",
        "请分析下面这段 transcript，并提出 memory 更新建议。",
        target.scope === "agent"
          ? `只为 agent memory 编写 proposals：agent:${target.agentType}。`
          : `只为 ${target.scope} memory 编写 proposals。`,
        "严格返回下面这个 JSON 结构：",
        '{"proposals":[{"action":"create|update|skip","type":"project|user|feedback|reference","slug":"short-kebab-slug","title":"short title","description":"one-line hook","content":"markdown memory body","reason":"why this is durable"}]}',
        "如果没有任何内容值得保存，就返回空的 proposals 数组。"
      ].join("\n")
    },
    ...input.messages
  ];
}

export function parseMemoryProposals(raw: string | null): MemoryProposal[] {
  if (!raw?.trim()) {
    return [];
  }

  const trimmed = raw.trim().replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const proposals = typeof parsed === "object" && parsed !== null && "proposals" in parsed
    ? (parsed as { proposals?: unknown }).proposals
    : parsed;
  if (!Array.isArray(proposals)) {
    return [];
  }

  return proposals
    .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
    .map((entry): MemoryProposal => {
      const action: MemoryProposal["action"] =
        entry.action === "update" || entry.action === "skip" ? entry.action : "create";
      const type: MemoryProposal["type"] =
        entry.type === "user" ||
        entry.type === "feedback" ||
        entry.type === "reference" ||
        entry.type === "project"
          ? entry.type
          : "project";
      return {
        action,
        type,
        slug: typeof entry.slug === "string" ? entry.slug : "",
        title: typeof entry.title === "string" ? entry.title : "",
        description: typeof entry.description === "string" ? entry.description : "",
        content: typeof entry.content === "string" ? entry.content : "",
        reason: typeof entry.reason === "string" ? entry.reason : undefined
      };
    })
    .filter((entry) => entry.action === "skip" || (entry.slug.trim() && entry.content.trim()));
}
