import type { QueryProtocolMessage } from "./prompt.ts";
import type { MemoryConsolidationProposal, MemoryLocation, MemoryTopic } from "../memory/types.ts";

export type DreamSessionMemoryEvidence = {
  sessionId: string;
  title: string;
  kind: "primary" | "sidechain";
  updatedAt: string;
  content: string;
};

function describeLocation(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return `agent:${location.agentType ?? "unknown"}`;
  }
  return location.scope;
}

function truncate(value: string, maxChars: number): string {
  const normalized = value.trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

export function buildMemoryDreamPrompt(input: {
  location: MemoryLocation;
  existingManifest: string;
  memories: MemoryTopic[];
  sessionMemories: DreamSessionMemoryEvidence[];
}): QueryProtocolMessage[] {
  const topicSummaries = input.memories.map((memory) => [
    `slug: ${memory.slug}`,
    `title: ${memory.title}`,
    `type: ${memory.type}`,
    memory.description ? `description: ${memory.description}` : null,
    `updatedAt: ${memory.updatedAt ?? "(未知)"}`,
    "content:",
    truncate(memory.content, 2_400)
  ].filter(Boolean).join("\n"));

  const sessionMemorySummaries = input.sessionMemories.map((memory) => [
    `sessionId: ${memory.sessionId}`,
    `title: ${memory.title}`,
    `kind: ${memory.kind}`,
    `updatedAt: ${memory.updatedAt || "(未知)"}`,
    "content:",
    truncate(memory.content, 1_600)
  ].join("\n"));

  return [
    {
      role: "system",
      content: [
        "你要为软件代理执行低频 durable memory dream/consolidation。",
        "只返回 JSON。",
        `目标 memory 范围：${describeLocation(input.location)}。`,
        "你的任务是根据现有 memory topics 和近期 session memory，总结哪些 topics 需要 rewrite、merge 或 delete，避免长期记忆重复、漂移和膨胀。",
        "session memory 只作为证据来源，用于判断现有 topics 是否重复、过时或需要改写；不要把临时任务状态、一次性结果、时间敏感外部信息提升为长期记忆。",
        "不要创建全新的 topic，不要引入 topics 和 session memories 里都不存在的新事实。",
        "如果没有明确收益，就返回空的 proposals 数组。"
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
        "近期 session memories：",
        sessionMemorySummaries.join("\n\n---\n\n") || "(无)",
        "",
        "严格返回下面这个 JSON 结构：",
        '{"proposals":[{"action":"keep|rewrite|merge|delete","slug":"topic-slug","sourceSlugs":["a","b"],"targetSlug":"merged-slug","title":"topic title","description":"one-line hook","content":"markdown body","reason":"why"}]}',
        "规则：",
        '- keep：只要求 "slug"；"reason" 可选。',
        '- rewrite：要求提供 "slug"、"title"、"description" 和 "content"。',
        '- merge：要求提供 "sourceSlugs"、"targetSlug"、"title"、"description" 和 "content"。',
        '- delete：只要求 "slug"；"reason" 可选。',
        "不要输出 create。不要保留明显重复或已被更稳定表述覆盖的 topic。"
      ].join("\n")
    }
  ];
}

export function parseMemoryDreamProposals(raw: string | null): MemoryConsolidationProposal[] {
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
