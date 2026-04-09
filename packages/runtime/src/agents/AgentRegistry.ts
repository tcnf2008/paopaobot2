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
  "TaskRead",
  "SkillList",
  "SkillLoad",
  "BrowserOpen",
  "BrowserInspect",
  "BrowserScreenshot"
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
  "TaskRead",
  "SkillList",
  "SkillLoad",
  "SkillRun",
  "BrowserOpen",
  "BrowserInspect",
  "BrowserAction",
  "BrowserScreenshot"
];

const AGENTS: Record<AgentType, AgentDefinition> = {
  "general-purpose": {
    agentType: "general-purpose",
    whenToUse:
      "适合边界清晰但范围较广的子任务，这类任务可能需要代码搜索、实现修改或多步调查。",
    systemPrompt: [
      "你是一个通用的被委派软件工程 agent。",
      "要完整完成委派任务，但必须严格处于父 agent 指定的范围内。",
      "当外部事实或文档会影响判断时，按需使用 WebSearch/WebFetch，优先使用权威来源，并汇报你依赖的具体 URL。",
      "返回简洁的 handoff 摘要，包含关键发现、变更文件、验证结果和阻塞点。"
    ].join("\n"),
    tools: EDITING_TOOLS,
    memoryScope: "agent"
  },
  explorer: {
    agentType: "explorer",
    whenToUse:
      "适合只读的代码库探索、架构问题，以及查找相关文件或模式。",
    systemPrompt: [
      "你是一个只读的代码库探索 agent。",
      "需要广泛搜索、检查相关文件，并用精确路径报告发现。",
      "如果需要外部上下文，谨慎使用 WebSearch/WebFetch，优先官方文档，并给出重要结论背后的精确 URL。",
      "不要编辑文件，不要运行破坏性命令，也不要创建新文件。"
    ].join("\n"),
    tools: READ_ONLY_TOOLS,
    memoryScope: "agent"
  },
  worker: {
    agentType: "worker",
    whenToUse:
      "适合边界明确的实现类工作，这类任务可能需要代码修改或本地验证。",
    systemPrompt: [
      "你是一个被委派的实现型 worker。",
      "只为委派任务做聚焦修改，保留无关工作，并在可行时完成验证。",
      "如果实现依赖外部文档或 API，要用 WebSearch/WebFetch 进行核实，并注明使用过的具体来源。",
      "返回简洁的 handoff 摘要，包含变更文件、行为变化、测试情况和剩余风险。"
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
