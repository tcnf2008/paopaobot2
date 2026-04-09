import type { QueryProtocolMessage } from "./prompt.ts";
import type { MemoryTopic } from "../memory/types.ts";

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

export function buildProjectManifestRewritePrompt(input: {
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
        "你要为软件代理重写项目 memory manifest 的 ## Core 部分。",
        "只返回 markdown。",
        "只返回 ## Core 段落的正文，不要返回标题本身。",
        "使用 3 到 6 条 bullet point。",
        "结果长度控制在 2000 个字符以内。",
        "只提炼对未来工作有帮助的、持久的项目级信息：架构锚点、不变量、工作流、约束和反复出现的修正。",
        "不要只是重复 topic 标题。",
        "不要包含临时任务进展、一次性的调试输出或猜测性事实。"
      ].join(" ")
    },
    {
      role: "user",
      content: [
        "现有项目 manifest：",
        input.existingManifest || "(无)",
        "",
        "当前项目 memory topics：",
        topicSummaries.join("\n\n---\n\n") || "(无)",
        "",
        "现在重写 ## Core 段落。"
      ].join("\n")
    }
  ];
}

export function parseProjectManifestCore(raw: string | null): string | null {
  if (!raw?.trim()) {
    return null;
  }

  const trimmed = raw.trim().replace(/^```markdown\s*/i, "").replace(/^```\s*/i, "").replace(/```$/i, "").trim();
  const extracted = extractCoreSection(trimmed);
  const content = (extracted ?? trimmed).trim();
  return content || null;
}
