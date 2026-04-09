import type { QueryProtocolMessage } from "./prompt.ts";
import type { MemoryConsolidationProposal, MemoryLocation, MemoryTopic } from "../memory/types.ts";

function describeLocation(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return `agent:${location.agentType ?? "unknown"}`;
  }
  return location.scope;
}

export function buildMemoryConsolidationPrompt(input: {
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
    memory.content.length > 3_000 ? `${memory.content.slice(0, 3_000).trim()}...` : memory.content
  ].filter(Boolean).join("\n"));

  return [
    {
      role: "system",
      content: [
        "你要为软件代理整理持久的 markdown memory。",
        "只返回 JSON。",
        `目标 memory 范围：${describeLocation(input.location)}。`,
        "你的任务是减少重复，让 memory 集合保持紧凑、稳定，并且便于后续检索。",
        "除非 merge、rewrite 或 delete 有明显收益，否则优先 keep。",
        "不要引入 memories 中本来不存在的新事实。",
        "不要保留临时任务进展、短期日志或过时的重复 topic。"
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
        "严格返回下面这个 JSON 结构：",
        '{"proposals":[{"action":"keep|rewrite|merge|delete","slug":"topic-slug","sourceSlugs":["a","b"],"targetSlug":"merged-slug","title":"topic title","description":"one-line hook","content":"markdown body","reason":"why"}]}',
        "规则：",
        '- keep：只要求 "slug"；"reason" 可选。',
        '- rewrite：要求提供 "slug"、"title"、"description" 和 "content"。',
        '- merge：要求提供 "sourceSlugs"、"targetSlug"、"title"、"description" 和 "content"。',
        '- delete：只要求 "slug"；"reason" 可选。',
        "如果不需要做语义层 consolidation，就返回空的 proposals 数组。"
      ].join("\n")
    }
  ];
}

export function parseMemoryConsolidationProposals(raw: string | null): MemoryConsolidationProposal[] {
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
    .map((entry): MemoryConsolidationProposal | null => {
      const action = typeof entry.action === "string" ? entry.action : "keep";
      if (action === "delete") {
        const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
        return slug ? { action: "delete", slug, reason: typeof entry.reason === "string" ? entry.reason : undefined } : null;
      }
      if (action === "rewrite") {
        const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
        const title = typeof entry.title === "string" ? entry.title : "";
        const description = typeof entry.description === "string" ? entry.description : "";
        const content = typeof entry.content === "string" ? entry.content : "";
        return slug && content.trim()
          ? { action: "rewrite", slug, title, description, content, reason: typeof entry.reason === "string" ? entry.reason : undefined }
          : null;
      }
      if (action === "merge") {
        const sourceSlugs = Array.isArray(entry.sourceSlugs)
          ? entry.sourceSlugs.filter((slug): slug is string => typeof slug === "string" && slug.trim().length > 0)
          : [];
        const targetSlug = typeof entry.targetSlug === "string" ? entry.targetSlug : "";
        const title = typeof entry.title === "string" ? entry.title : "";
        const description = typeof entry.description === "string" ? entry.description : "";
        const content = typeof entry.content === "string" ? entry.content : "";
        return sourceSlugs.length >= 2 && targetSlug.trim() && content.trim()
          ? { action: "merge", sourceSlugs, targetSlug, title, description, content, reason: typeof entry.reason === "string" ? entry.reason : undefined }
          : null;
      }

      const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
      return slug ? { action: "keep", slug, reason: typeof entry.reason === "string" ? entry.reason : undefined } : null;
    })
    .filter((proposal): proposal is MemoryConsolidationProposal => Boolean(proposal));
}
