import type { QueryProtocolMessage } from "./prompt.ts";
import type { MemoryProposal } from "../memory/types.ts";

const MEMORY_EXTRACTION_SYSTEM_PROMPT = [
  "You extract durable memories for a software agent.",
  "Return JSON only, matching the requested schema.",
  "Only save stable cross-session information: project conventions, user preferences, repeated feedback, or durable references.",
  "Do not save temporary task progress, one-off command output, transient errors, secrets, credentials, or information already obvious from source files."
].join(" ");

export function buildMemoryExtractionPrompt(input: {
  messages: QueryProtocolMessage[];
  existingManifest: string;
}): QueryProtocolMessage[] {
  return [
    {
      role: "system",
      content: MEMORY_EXTRACTION_SYSTEM_PROMPT
    },
    {
      role: "user",
      content: [
        "Existing memory manifest:",
        input.existingManifest || "(none)",
        "",
        "Analyze the following transcript slice and propose memory updates.",
        "Return exactly this JSON shape:",
        '{"proposals":[{"action":"create|update|skip","type":"project|user|feedback|reference","slug":"short-kebab-slug","title":"short title","description":"one-line hook","content":"markdown memory body","reason":"why this is durable"}]}',
        "Use an empty proposals array if nothing should be saved."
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
