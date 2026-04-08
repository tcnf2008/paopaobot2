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
    `updatedAt: ${memory.updatedAt ?? "(unknown)"}`,
    "content:",
    memory.content.length > 2_000 ? `${memory.content.slice(0, 2_000).trim()}...` : memory.content
  ].filter(Boolean).join("\n"));

  return [
    {
      role: "system",
      content: [
        "You rewrite the core section of the project memory manifest for a software agent.",
        "Return markdown only.",
        "Return only the body for the ## Core section, not the heading.",
        "Use 3 to 6 bullet points.",
        "Keep the result under 2000 characters.",
        "Capture only durable, project-wide information that helps future work: architecture anchors, invariants, workflows, constraints, and repeated corrections.",
        "Do not merely restate topic titles.",
        "Do not include temporary task progress, one-off debugging output, or speculative facts."
      ].join(" ")
    },
    {
      role: "user",
      content: [
        "Existing project manifest:",
        input.existingManifest || "(none)",
        "",
        "Current project memory topics:",
        topicSummaries.join("\n\n---\n\n") || "(none)",
        "",
        "Rewrite the ## Core section now."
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
