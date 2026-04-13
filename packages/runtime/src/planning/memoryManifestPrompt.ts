import type { QueryProtocolMessage } from "./prompt.ts";
import type { MemoryLocation, MemoryTopic } from "../memory/types.ts";

function describeLocation(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return `agent:${location.agentType ?? "unknown"}`;
  }
  return location.scope;
}

export function buildMemoryManifestRewritePrompt(input: {
  location: MemoryLocation;
  existingManifest: string;
  memories: MemoryTopic[];
}): QueryProtocolMessage[] {
  const topicSummaries = input.memories.map((memory) => [
    `slug: ${memory.slug}`,
    `title: ${memory.title}`,
    `type: ${memory.type}`,
    memory.description ? `description: ${memory.description}` : null,
    `updatedAt: ${memory.updatedAt ?? "(未知)"}`,
    "content:",
    memory.content.length > 2_000 ? `${memory.content.slice(0, 2_000).trim()}...` : memory.content
  ].filter(Boolean).join("\n"));

  return [
    {
      role: "system",
      content: [
        "你要为软件代理重写 durable memory manifest 的 ## Core 部分。",
        `目标 memory 范围：${describeLocation(input.location)}。`,
        "只返回 markdown。",
        "只返回 ## Core 段落正文，不要返回标题本身。",
        "使用 3 到 6 条 bullet point。",
        "结果长度控制在 2000 个字符以内。",
        "只能总结输入 memories 中已经存在的稳定事实、策略、反馈和引用，不要引入新事实。",
        "不要包含临时任务进展、时间敏感外部状态、一次性报错或命令输出。"
      ].join(" ")
    },
    {
      role: "user",
      content: [
        "现有 manifest：",
        input.existingManifest || "(无)",
        "",
        "当前 memory topics：",
        topicSummaries.join("\n\n---\n\n") || "(无)",
        "",
        "现在重写 ## Core 段落。"
      ].join("\n")
    }
  ];
}

function extractCoreSection(raw: string): string | null {
  const lines = raw.split("\n");
  const body: string[] = [];
  let collecting = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "## Core") {
      collecting = true;
      continue;
    }
    if (collecting && /^##\s+/.test(trimmed)) {
      break;
    }
    if (collecting) {
      body.push(line);
    }
  }

  const content = body.join("\n").trim();
  return content || null;
}

export function parseMemoryManifestCore(raw: string | null): string | null {
  if (!raw?.trim()) {
    return null;
  }

  const trimmed = raw
    .trim()
    .replace(/^```markdown\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const extracted = extractCoreSection(trimmed);
  const content = (extracted ?? trimmed).trim();
  return content || null;
}
