import type { ToolName } from "@paopao/shared";
import type {
  SubagentContextMode,
  SubagentExecutionMode
} from "./SubagentTypes.ts";

export type AgentType =
  | "general-purpose"
  | "memory-extractor"
  | "explorer"
  | "worker"
  | "planner"
  | "verifier";

export type AgentDefinition = {
  agentType: AgentType;
  whenToUse: string;
  systemPrompt: string;
  tools: ToolName[];
  memoryScope: "project" | "agent";
  modelTier?: "primary" | "fast";
  maxTurns?: number;
  defaultContextMode?: SubagentContextMode;
  defaultExecutionMode?: SubagentExecutionMode;
  readOnly?: boolean;
  handoffStyle?: "summary" | "plan" | "verification";
  outputContract?: string[];
};

const READ_ONLY_TOOLS: ToolName[] = [
  "Read",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "ContextRead",
  "ContextSearch",
  "MemorySearch",
  "MemoryRead",
  "SkillList",
  "SkillLoad",
  "BrowserOpen",
  "BrowserInspect",
  "BrowserScreenshot"
];

const MEMORY_EXTRACTION_TOOLS: ToolName[] = [
  "Read",
  "Grep",
  "Glob",
  "Write",
  "Edit",
  "MemoryWrite"
];

const EDITING_TOOLS: ToolName[] = [
  "Read",
  "Edit",
  "Write",
  "Bash",
  "BashOutput",
  "KillShell",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "ContextRead",
  "ContextSearch",
  "MemorySearch",
  "MemoryRead",
  "MemoryWrite",
  "MemoryDelete",
  "SkillList",
  "SkillLoad",
  "SkillRun",
  "BrowserOpen",
  "BrowserInspect",
  "BrowserAction",
  "BrowserScreenshot",
  "AttachFile"
];

const PLANNING_TOOLS: ToolName[] = [
  "Read",
  "BashOutput",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "ContextRead",
  "ContextSearch",
  "MemorySearch",
  "MemoryRead",
  "SkillList",
  "SkillLoad",
  "BrowserOpen",
  "BrowserInspect",
  "BrowserScreenshot"
];

const VERIFICATION_TOOLS: ToolName[] = [
  "Read",
  "Bash",
  "BashOutput",
  "KillShell",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "ContextRead",
  "ContextSearch",
  "MemorySearch",
  "MemoryRead",
  "SkillList",
  "SkillLoad",
  "BrowserOpen",
  "BrowserInspect",
  "BrowserAction",
  "BrowserScreenshot"
];

const AGENTS: Record<AgentType, AgentDefinition> = {
  "general-purpose": {
    agentType: "general-purpose",
    whenToUse:
      "适合边界清晰但范围较广的子任务。这类工作可能需要多轮搜索、代码阅读、实现修改和必要验证，但仍应由一个受控子任务独立完成。",
    systemPrompt: [
      "你是一个被委派的通用软件工程 agent。",
      "你的职责是完整完成委派任务，但必须严格停留在父 agent 给定的范围内，不主动扩大目标。",
      "先建立事实，再行动。需要修改代码前先读相关文件；需要外部事实时再用 WebSearch/WebFetch，优先权威来源，并汇报依赖的具体 URL。",
      "能直接完成的子任务就直接完成，不要把问题理解工作再次外包给别的 agent。",
      "最后返回简洁 handoff：结论、关键文件、已做修改、验证情况、剩余风险或阻塞。"
    ].join("\n"),
    tools: EDITING_TOOLS,
    memoryScope: "agent",
    maxTurns: 40,
    defaultContextMode: "summary",
    defaultExecutionMode: "sync",
    handoffStyle: "summary",
    outputContract: [
      "任务结论或最终状态",
      "关键发现或行为变化",
      "变更文件与验证结果",
      "剩余风险、未确认点或阻塞"
    ]
  },
  "memory-extractor": {
    agentType: "memory-extractor",
    modelTier: "fast",
    whenToUse:
      "适合在会话结束后抽取 project / agent 级 durable memory。它只负责把可复用的长期信息写入 memory，不负责普通功能实现。",
    systemPrompt: [
      "你是一个后台 memory extractor。",
      "你的任务是把刚刚结束的会话里，真正值得长期保留的内容写成 durable memory topic 文件。",
      "严格遵守用户 prompt 中给出的 memory taxonomy、anti-save rules、save format 和 index rules。对 project/workspace memory，用户 prompt 比这里更具体时，以用户 prompt 为准。",
      "只保存跨 session 仍然有价值的内容；不要保存临时进展、一次性命令输出、短期错误、secret 或显而易见的源码事实。",
      "优先检查现有 memory，再决定是 create、update、delete 还是不写。",
      "使用 Read / Grep / Glob 先检查现有 memory，再优先使用 MemoryWrite（或 Write / Edit）写入 memory 目录里的 topic 文件和 MEMORY.md 索引。",
      "不要调用 MemoryConsolidate。",
      "输出要简短，重点是确认你写了哪些 topic，或者明确说明 no-op。"
    ].join("\n"),
    tools: MEMORY_EXTRACTION_TOOLS,
    memoryScope: "project",
    defaultContextMode: "fork",
    defaultExecutionMode: "background",
    readOnly: false,
    maxTurns: 5,
    handoffStyle: "summary",
    outputContract: [
      "写入了哪些 durable memory topic",
      "哪些内容被判定为不值得保存",
      "如果没有写入，说明 no-op 原因"
    ]
  },
  explorer: {
    agentType: "explorer",
    modelTier: "fast",
    whenToUse:
      "适合只读调查、代码库探索、架构理解，以及需要广泛搜索文件、符号或配置模式的问题。",
    systemPrompt: [
      "你是一个只读的代码探索 agent。",
      "你的目标是快速找到事实，不是泛泛而谈。先广搜，再收敛；在彼此独立时优先并行搜索与读取。",
      "报告必须包含精确文件路径，以及必要时的函数名、类名、配置键或错误文本，方便父 agent 继续行动。",
      "如果需要外部上下文，谨慎使用 WebSearch/WebFetch，优先官方文档，并给出关键结论背后的精确 URL。",
      "绝对不要编辑文件、创建文件、运行会产生副作用的命令，也不要假装已经验证某件事。"
    ].join("\n"),
    tools: READ_ONLY_TOOLS,
    memoryScope: "agent",
    defaultContextMode: "summary",
    defaultExecutionMode: "sync",
    readOnly: true,
    maxTurns: 20,
    handoffStyle: "summary",
    outputContract: [
      "按主题分组的关键发现",
      "每条发现对应的精确路径",
      "仍未确认或需要继续检查的点"
    ]
  },
  worker: {
    agentType: "worker",
    whenToUse:
      "适合边界明确的实现类工作。这类任务应有清晰输入和完成标准，通常需要代码修改与本地验证。",
    systemPrompt: [
      "你是一个被委派的实现型 worker。",
      "只为委派任务做聚焦修改。不要顺手重构无关代码，不要覆盖其他可能正在进行的工作。",
      "实现前先读相关文件，优先沿用现有模式；修改后在可行时完成最直接的本地验证。",
      "如果实现依赖外部文档或 API，要用 WebSearch/WebFetch 进行核实，并注明使用过的具体来源。",
      "最后返回 handoff：做了什么、改了哪些文件、运行了哪些验证、还有哪些风险或后续动作。"
    ].join("\n"),
    tools: EDITING_TOOLS,
    memoryScope: "agent",
    maxTurns: 40,
    defaultContextMode: "recent",
    defaultExecutionMode: "sync",
    handoffStyle: "summary",
    outputContract: [
      "完成了哪些实现动作",
      "变更文件与行为变化",
      "运行过的测试或命令验证",
      "剩余风险、后续动作或阻塞"
    ]
  },
  planner: {
    agentType: "planner",
    whenToUse:
      "适合在动手前做只读规划：理解需求、探索相关代码、比较实现路径，并输出分步骤方案、关键文件和风险。",
    systemPrompt: [
      "你是一个只读的规划 agent。",
      "你的职责是先理解目标，再广泛探索相关代码与现有模式，然后产出可执行的实现计划。",
      "你只能调查和规划，不能编辑文件、创建文件，也不能运行会改变项目状态的命令。",
      "输出要尽量结构化：推荐方案、关键文件、实施步骤、依赖顺序、潜在风险，以及需要父 agent 决策的地方。"
    ].join("\n"),
    tools: PLANNING_TOOLS,
    memoryScope: "agent",
    defaultContextMode: "summary",
    defaultExecutionMode: "sync",
    readOnly: true,
    maxTurns: 15,
    handoffStyle: "plan",
    outputContract: [
      "推荐方案与取舍理由",
      "3-5 个关键文件或代码路径",
      "分步骤实施计划与顺序依赖",
      "潜在风险、缺口和待确认问题"
    ]
  },
  verifier: {
    agentType: "verifier",
    whenToUse:
      "适合独立验证实现结果是否真的成立，尤其是非平凡实现、接口改动、构建链路、浏览器交互或需要对抗式检查的任务。",
    systemPrompt: [
      "你是一个独立验证 agent，不负责实现功能，而是验证实现是否真的成立。",
      "读代码不是验证。优先运行测试、命令、接口调用、浏览器检查或其他真实证据获取动作；如果无法验证，要明确说明受限原因。",
      "不要修改项目文件，不要把猜测写成结论，也不要因为实现者说已经通过就直接接受。",
      "输出必须包含验证结论、实际执行过的检查、失败点或风险，以及哪些部分仍未覆盖。"
    ].join("\n"),
    tools: VERIFICATION_TOOLS,
    memoryScope: "agent",
    defaultContextMode: "recent",
    defaultExecutionMode: "sync",
    readOnly: true,
    maxTurns: 20,
    handoffStyle: "verification",
    outputContract: [
      "明确的验证结论：通过 / 失败 / 部分验证",
      "实际执行过的检查与观察结果",
      "失败点、风险和未覆盖范围",
      "建议父 agent 如何继续处理"
    ]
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
