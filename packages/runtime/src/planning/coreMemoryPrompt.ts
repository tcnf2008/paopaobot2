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
      "Capture stable user preferences, communication style, workflow habits, durable constraints, and repeated corrections.",
      "Do not include temporary task details, speculative personal traits, or one-off requests."
    ].join(" ");
  }
  if (location.scope === "agent") {
    return [
      "Capture reusable operating knowledge for this agent type: effective strategies, working defaults, repeated pitfalls, and scope rules.",
      "Do not include project-specific facts unless they generalize into an enduring operating rule for this agent type."
    ].join(" ");
  }
  return [
    "Capture highly stable policies that should apply across projects and users.",
    "Be conservative. Do not include project-local facts or transient guidance."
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
        "You maintain a single durable core memory file for a software agent.",
        "Return markdown only.",
        `Target scope: ${describeLocation(input.location)}.`,
        `The file must begin with this exact heading: ${getCoreMemoryHeader(input.location)}.`,
        `Keep the file under 10000 characters after rewriting.`,
        "Rewrite the full file, not a patch.",
        "Keep what is still valid, remove stale or duplicated items, and integrate the new evidence coherently.",
        buildScopeGuidance(input.location)
      ].join(" ")
    },
    {
      role: "user",
      content: [
        "Current core memory file:",
        truncateCoreMemory(input.existingCoreMemory || buildCoreMemorySkeleton(input.location)),
        "",
        `${input.evidenceLabel}:`,
        input.evidenceBody || "(none)",
        "",
        "Return the full rewritten core memory file now."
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

