import type { QueryProtocolMessage } from "./prompt.ts";
import type { MemoryProposal } from "../memory/types.ts";

type MemoryExtractionTarget =
  | { scope: "project" }
  | { scope: "agent"; agentType: string; whenToUse?: string }
  | { scope: "user" }
  | { scope: "global" };

function buildMemoryExtractionSystemPrompt(target: MemoryExtractionTarget): string {
  const base = [
    "You extract durable memories for a software agent.",
    "Return JSON only, matching the requested schema.",
    "Do not save temporary task progress, one-off command output, transient errors, secrets, credentials, or information already obvious from source files."
  ];

  if (target.scope === "agent") {
    return [
      ...base,
      `Target memory scope: agent:${target.agentType}.`,
      target.whenToUse ? `Agent purpose: ${target.whenToUse}` : null,
      "Only save reusable operating experience for this agent type: effective search or edit strategies, project-specific workflow hints for this agent, user feedback that should change this agent's future behavior, or durable references this agent repeatedly needs.",
      "Do not save general project facts unless they directly help this agent type operate better next time."
    ].filter(Boolean).join(" ");
  }

  if (target.scope === "user") {
    return [
      ...base,
      "Target memory scope: user.",
      "Only save durable user preferences, communication style, repeated feedback about how the assistant should behave, or stable user workflow habits.",
      "Do not save task details, inferred personal attributes, or one-off instructions that only apply to the current request."
    ].join(" ");
  }

  if (target.scope === "global") {
    return [
      ...base,
      "Target memory scope: global.",
      "Only save highly stable application-level rules that should apply across projects and users.",
      "Use this scope sparingly; prefer an empty proposals array unless the transcript explicitly provides global policy."
    ].join(" ");
  }

  return [
    ...base,
    "Target memory scope: project.",
    "Only save stable cross-session information: project conventions, user preferences, repeated feedback, or durable references."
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
        "Existing memory manifest:",
        input.existingManifest || "(none)",
        "",
        "Analyze the following transcript slice and propose memory updates.",
        target.scope === "agent"
          ? `Write proposals for agent memory only: agent:${target.agentType}.`
          : `Write proposals for ${target.scope} memory only.`,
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
