import type { QueryProtocolMessage } from "./prompt.ts";
import type { MemoryLocation } from "../memory/types.ts";
import { buildCoreMemorySkeleton, getCoreMemoryHeader, truncateCoreMemory } from "../memory/coreMemory.ts";

function describeLocation(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return `agent:${location.agentType ?? "unknown"}`;
  }
  return location.scope;
}

function buildScopeGuidance(location: MemoryLocation): string {
  if (location.scope === "user") {
    return [
      "记录稳定的用户偏好、沟通风格、工作习惯、持久约束和反复出现的修正。",
      "不要包含临时任务细节、推测性的个人特征或一次性请求。"
    ].join(" ");
  }
  if (location.scope === "agent") {
    return [
      "记录该 agent 类型可复用的操作知识：有效策略、工作默认值、重复出现的陷阱和范围规则。",
      "除非能抽象成该 agent 类型长期适用的操作规则，否则不要写入项目特有事实。"
    ].join(" ");
  }
  return [
    "记录应跨项目、跨用户适用的高稳定性策略。",
    "保持保守。不要写入项目局部事实或短期指导。"
  ].join(" ");
}

export function buildCoreMemoryRewritePrompt(input: {
  location: MemoryLocation;
  existingCoreMemory: string;
  evidenceLabel: string;
  evidenceBody: string;
}): QueryProtocolMessage[] {
  return [
    {
      role: "system",
      content: [
        "你要维护软件代理的一份单一、持久的 core memory 文件。",
        "只返回 markdown。",
        `目标范围：${describeLocation(input.location)}。`,
        `文件必须以这个精确标题开头：${getCoreMemoryHeader(input.location)}。`,
        "重写后文件长度必须小于 10000 个字符。",
        "返回完整重写后的文件，不要返回 patch。",
        "保留仍然有效的内容，删除过时或重复的条目，并把新证据连贯地整合进去。",
        buildScopeGuidance(input.location)
      ].join(" ")
    },
    {
      role: "user",
      content: [
        "当前 core memory 文件：",
        truncateCoreMemory(input.existingCoreMemory || buildCoreMemorySkeleton(input.location)),
        "",
        `${input.evidenceLabel}:`,
        input.evidenceBody || "(无)",
        "",
        "现在返回完整重写后的 core memory 文件。"
      ].join("\n")
    }
  ];
}

export function parseCoreMemoryRewrite(raw: string | null, location: MemoryLocation): string | null {
  if (!raw?.trim()) {
    return null;
  }

  const trimmed = raw.trim().replace(/^```markdown\s*/i, "").replace(/^```\s*/i, "").replace(/```$/i, "").trim();
  const withHeader = trimmed.startsWith("#")
    ? trimmed
    : `${getCoreMemoryHeader(location)}\n\n${trimmed}`;
  return truncateCoreMemory(withHeader);
}
