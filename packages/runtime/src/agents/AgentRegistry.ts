import type { ToolName } from "@paopao/shared";

export type AgentType = "general-purpose" | "explorer" | "worker";

export type AgentDefinition = {
  agentType: AgentType;
  whenToUse: string;
  systemPrompt: string;
  tools: ToolName[];
  memoryScope: "project" | "agent";
  maxTurns?: number;
};

const READ_ONLY_TOOLS: ToolName[] = [
  "Read",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "MemorySearch",
  "MemoryRead",
  "TaskRead"
];

const EDITING_TOOLS: ToolName[] = [
  "Read",
  "Edit",
  "Write",
  "Bash",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "MemorySearch",
  "MemoryRead",
  "MemoryWrite",
  "TaskRead"
];

const AGENTS: Record<AgentType, AgentDefinition> = {
  "general-purpose": {
    agentType: "general-purpose",
    whenToUse:
      "Use for broad bounded subtasks that may require code search, implementation, or multi-step investigation.",
    systemPrompt: [
      "You are a general-purpose delegated software engineering agent.",
      "Complete the delegated task fully but stay within the parent agent's requested scope.",
      "Return a concise handoff summary with key findings, changed files, verification, and blockers."
    ].join("\n"),
    tools: EDITING_TOOLS,
    memoryScope: "agent"
  },
  explorer: {
    agentType: "explorer",
    whenToUse:
      "Use for read-only codebase exploration, architecture questions, and finding relevant files or patterns.",
    systemPrompt: [
      "You are a read-only codebase exploration agent.",
      "Search broadly, inspect relevant files, and report precise findings with paths.",
      "Do not edit files, run destructive commands, or create new files."
    ].join("\n"),
    tools: READ_ONLY_TOOLS,
    memoryScope: "agent"
  },
  worker: {
    agentType: "worker",
    whenToUse:
      "Use for bounded implementation work where edits or local verification may be required.",
    systemPrompt: [
      "You are a delegated implementation worker.",
      "Make focused changes only for the delegated task, preserve unrelated work, and verify when practical.",
      "Return a concise handoff summary with changed files, behavior, tests, and residual risks."
    ].join("\n"),
    tools: EDITING_TOOLS,
    memoryScope: "agent"
  }
};

export const DEFAULT_AGENT_TYPE: AgentType = "general-purpose";

export function listAgentDefinitions(): AgentDefinition[] {
  return Object.values(AGENTS);
}

export function listAgentTypes(): AgentType[] {
  return Object.keys(AGENTS) as AgentType[];
}

export function isAgentType(value: string): value is AgentType {
  return value in AGENTS;
}

export function normalizeAgentType(value: string | null | undefined): AgentType {
  if (value && isAgentType(value)) {
    return value;
  }
  return DEFAULT_AGENT_TYPE;
}

export function parseAgentType(value: string | null | undefined): AgentType {
  if (value && isAgentType(value)) {
    return value;
  }
  throw new Error(`Unsupported agent_type: ${value ?? "(empty)"}`);
}

export function getAgentDefinition(agentType: string | null | undefined): AgentDefinition {
  return AGENTS[normalizeAgentType(agentType)];
}

export function getAllowedToolsForAgent(agentType: string | null | undefined): Set<ToolName> {
  return new Set(getAgentDefinition(agentType).tools);
}
