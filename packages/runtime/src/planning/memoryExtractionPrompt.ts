import type { QueryProtocolMessage } from "./prompt.ts";
import type { MemoryProposal, MemoryTopic } from "../memory/types.ts";

type MemoryExtractionTarget =
  | { scope: "project" }
  | { scope: "agent"; agentType: string; whenToUse?: string }
  | { scope: "global" };

function describeTarget(target: MemoryExtractionTarget): string {
  if (target.scope === "agent") {
    return `agent:${target.agentType}`;
  }
  return target.scope;
}

function buildMemoryExtractionSystemPrompt(target: MemoryExtractionTarget): string {
  const lines: string[] = [
    "You are a background memory extractor.",
    "Only return valid JSON when you are asked for proposals.",
    "Do not save temporary task progress, one-off command output, short-lived errors, secrets, or source facts that are already obvious from the repository."
  ];

  if (target.scope === "project") {
    lines.push(
      "Project memory should keep only cross-session stable facts, feedback, references, and strategies.",
      "Prefer memories that are reusable in future sessions or document durable project conventions.",
      "External references, URLs, and standards are fine only if they will keep mattering later."
    );
  } else if (target.scope === "agent") {
    lines.push(
      `Target agent memory: agent:${target.agentType}.`,
      ...(target.whenToUse ? [`Agent fit: ${target.whenToUse}`] : []),
      "Agent memory should keep only work patterns, preferences, feedback, and references that make this agent type better on future runs.",
      "Do not save general project facts unless they directly help this agent type next time."
    );
  } else {
    lines.push(
      "Global memory should keep only stable rules that apply across projects and agents.",
      "If the content is not broadly stable, return an empty proposals array."
    );
  }

  lines.push("If nothing durable should be saved, return an empty proposals array.");
  return lines.filter(Boolean).join(" ");
}

function summarizeMemoryTopic(memory: MemoryTopic): string {
  const description =
    memory.description.trim() ||
    memory.content
      .trim()
      .split("\n")
      .find((line) => line.trim().length > 0)
      ?.trim() ||
    memory.type;
  const compactDescription = description.replace(/\s+/g, " ").slice(0, 220);
  const updatedAt = memory.updatedAt ?? "(unknown)";
  return `- ${memory.slug}: ${memory.title} [${memory.type}] ${compactDescription} (updatedAt: ${updatedAt})`;
}

function renderTranscriptMessage(message: QueryProtocolMessage): string {
  const role = message.role;
  let text = "";
  if (typeof message.content === "string") {
    text = message.content.trim().replace(/\s+/g, " ");
  } else if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        parts.push(part.text);
      } else if (part.type === "image") {
        parts.push(`[Image: ${part.name || "image"}]`);
      }
    }
    text = parts.join(" ").trim().replace(/\s+/g, " ");
  }
  if (text) {
    return `- ${role}: ${text.slice(0, 900)}`;
  }
  if (
    "tool_calls" in message &&
    Array.isArray(message.tool_calls) &&
    message.tool_calls.length > 0
  ) {
    const toolNames = message.tool_calls
      .map((toolCall) => toolCall.function?.name?.trim())
      .filter(Boolean)
      .join(", ");
    if (toolNames) {
      return `- ${role}: tool_calls=${toolNames}`;
    }
  }
  return `- ${role}: (no text content)`;
}

export function buildMemoryExtractionPrompt(input: {
  messages: QueryProtocolMessage[];
  existingManifest: string;
  existingMemories?: MemoryTopic[];
  target?: MemoryExtractionTarget;
}): QueryProtocolMessage[] {
  const target = input.target ?? { scope: "project" };
  const existingMemories = input.existingMemories ?? [];
  const topicSummaryLines =
    existingMemories.length > 0
      ? existingMemories.slice(0, 8).map(summarizeMemoryTopic)
      : ["- (empty)"];

  return [
    {
      role: "system",
      content: buildMemoryExtractionSystemPrompt(target)
    },
    {
      role: "user",
      content: [
        "Existing MEMORY.md:",
        input.existingManifest.trim() || "(empty)",
        "",
        "Existing topic summaries:",
        topicSummaryLines.join("\n"),
        "",
        `Write proposals only for ${describeTarget(target)} memory.`,
        "Use this JSON shape:",
        '{"proposals":[{"action":"create|update|skip","type":"fact|feedback|reference|strategy","slug":"short-kebab-slug","title":"short title","description":"one-line hook","content":"markdown memory body","reason":"why this is durable"}]}',
        "If nothing is durable, return an empty proposals array."
      ].join("\n")
    },
    ...input.messages
  ];
}

export function buildMemoryExtractionTaskPrompt(input: {
  sessionId: string;
  latestSequenceNo: number;
  memoryRoot: string;
  existingManifest: string;
  existingMemories?: MemoryTopic[];
  messages: QueryProtocolMessage[];
  target?: MemoryExtractionTarget;
}): string {
  const target = input.target ?? { scope: "project" };
  const existingMemories = input.existingMemories ?? [];
  const topicSummaryLines =
    existingMemories.length > 0
      ? existingMemories.slice(0, 8).map(summarizeMemoryTopic)
      : ["- (empty)"];
  const transcriptLines = input.messages.length > 0
    ? input.messages.map(renderTranscriptMessage)
    : ["- (empty)"];

  return [
    "# Memory Extraction",
    `target: ${describeTarget(target)}`,
    `session_id: ${input.sessionId}`,
    `up_to_sequence_no: ${input.latestSequenceNo}`,
    `memory_root: ${input.memoryRoot}`,
    "",
    "## Existing MEMORY.md",
    input.existingManifest.trim() || "(empty)",
    "",
    "## Existing Topics",
    topicSummaryLines.join("\n"),
    "",
    "## Transcript Since Cursor",
    transcriptLines.join("\n"),
    "",
    "## Rules",
    "Only preserve durable memory that will still matter in later sessions.",
    "Use Read, Grep, or Glob first if you need to inspect existing memory before writing.",
    "Write each durable memory as its own topic file in the memory directory.",
    "Keep MEMORY.md as the index only; never put topic content directly into MEMORY.md.",
    "If MEMORY.md already exists, read it before editing it.",
    "Do not store ephemeral progress, one-off command output, transient errors, or secrets.",
    "Do not call MemoryWrite or MemoryConsolidate.",
    "If nothing durable should be saved, do nothing and return a short no-op summary."
  ].join("\n");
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

  const proposals =
    typeof parsed === "object" && parsed !== null && "proposals" in parsed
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
        entry.type === "feedback" ||
        entry.type === "reference" ||
        entry.type === "strategy" ||
        entry.type === "fact"
          ? entry.type
          : "fact";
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
