import type { MemoryLocation, MemoryScope } from "./types.ts";

export const CORE_MEMORY_MAX_CHARS = 10_000;

const CORE_MEMORY_SCOPE_SET = new Set<MemoryScope>(["user", "agent", "global"]);

export function isCoreMemoryScope(scope: MemoryScope): boolean {
  return CORE_MEMORY_SCOPE_SET.has(scope);
}

export function isCoreMemoryLocation(location: MemoryLocation): boolean {
  return isCoreMemoryScope(location.scope);
}

export function getCoreMemoryHeader(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return `# Agent Core Memory: ${location.agentType ?? "unknown"}`;
  }
  if (location.scope === "user") {
    return "# User Core Memory";
  }
  return "# Global Core Memory";
}

export function buildCoreMemorySkeleton(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return [
      getCoreMemoryHeader(location),
      "",
      "## Role",
      "- None yet.",
      "",
      "## Effective Strategies",
      "- None yet.",
      "",
      "## Working Defaults",
      "- None yet.",
      "",
      "## Pitfalls",
      "- None yet.",
      "",
      "## Scope Rules",
      "- None yet.",
      ""
    ].join("\n");
  }

  if (location.scope === "user") {
    return [
      getCoreMemoryHeader(location),
      "",
      "## Preferences",
      "- None yet.",
      "",
      "## Communication",
      "- None yet.",
      "",
      "## Workflow",
      "- None yet.",
      "",
      "## Constraints",
      "- None yet.",
      "",
      "## Durable Corrections",
      "- None yet.",
      ""
    ].join("\n");
  }

  return [
    getCoreMemoryHeader(location),
    "",
    "## Always Apply",
    "- None yet.",
    "",
    "## Cross-Project Defaults",
    "- None yet.",
    "",
    "## Safety Rules",
    "- None yet.",
    "",
    "## Stable Policies",
    "- None yet.",
    ""
  ].join("\n");
}

export function truncateCoreMemory(value: string, maxChars = CORE_MEMORY_MAX_CHARS): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return trimmed.slice(0, maxChars).trimEnd();
}

export function isCoreMemoryDocument(raw: string, location: MemoryLocation): boolean {
  return raw.trimStart().startsWith(getCoreMemoryHeader(location));
}

export function getCoreMemoryNoteLabel(location: MemoryLocation): string {
  if (location.scope === "agent") {
    return `Agent core memory (${location.agentType ?? "unknown"})`;
  }
  if (location.scope === "user") {
    return "User core memory";
  }
  return "Global core memory";
}

