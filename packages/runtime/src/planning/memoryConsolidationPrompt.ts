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
    `updatedAt: ${memory.updatedAt ?? "(unknown)"}`,
    "content:",
    memory.content.length > 3_000 ? `${memory.content.slice(0, 3_000).trim()}...` : memory.content
  ].filter(Boolean).join("\n"));

  return [
    {
      role: "system",
      content: [
        "You consolidate durable markdown memories for a software agent.",
        "Return JSON only.",
        `Target memory scope: ${describeLocation(input.location)}.`,
        "Your job is to reduce duplication and keep the memory set compact, stable, and useful for later retrieval.",
        "Prefer keep unless there is a clear benefit from merge, rewrite, or delete.",
        "Do not introduce new facts that are not already present in the memories.",
        "Do not keep temporary task progress, transient logs, or outdated duplicate topics."
      ].join(" ")
    },
    {
      role: "user",
      content: [
        "Existing manifest:",
        input.existingManifest || "(none)",
        "",
        "Current memory topics:",
        topicSummaries.join("\n\n---\n\n") || "(none)",
        "",
        "Return exactly this JSON shape:",
        '{"proposals":[{"action":"keep|rewrite|merge|delete","slug":"topic-slug","sourceSlugs":["a","b"],"targetSlug":"merged-slug","title":"topic title","description":"one-line hook","content":"markdown body","reason":"why"}]}',
        "Rules:",
        '- keep: only requires "slug"; optional "reason".',
        '- rewrite: requires "slug", "title", "description", and "content".',
        '- merge: requires "sourceSlugs", "targetSlug", "title", "description", and "content".',
        '- delete: only requires "slug"; optional "reason".',
        "Use an empty proposals array if no semantic consolidation is needed."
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
