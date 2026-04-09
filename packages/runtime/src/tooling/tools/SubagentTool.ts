import { buildTool } from "../buildTool.ts";
import { coerceOptionalString, coerceRequiredString } from "../common.ts";
import { listAgentTypes, parseAgentType, type AgentType } from "../../agents/AgentRegistry.ts";
import type { SubagentContextMode, SubagentExecutionMode } from "../../agents/SubagentTypes.ts";

type SubagentToolInput = {
  prompt: string;
  title?: string;
  agent_type: AgentType;
  context_mode: SubagentContextMode;
  execution_mode: SubagentExecutionMode;
};

const CONTEXT_MODES: SubagentContextMode[] = ["none", "summary", "recent", "fork"];
const EXECUTION_MODES: SubagentExecutionMode[] = ["sync", "background"];

function parseContextMode(value: string | undefined, agentType: AgentType): SubagentContextMode {
  if (!value) {
    return agentType === "worker" ? "recent" : "summary";
  }
  if (CONTEXT_MODES.includes(value as SubagentContextMode)) {
    return value as SubagentContextMode;
  }
  throw new Error("context_mode must be none, summary, recent, or fork.");
}

function parseExecutionMode(value: string | undefined): SubagentExecutionMode {
  if (!value) {
    return "sync";
  }
  if (EXECUTION_MODES.includes(value as SubagentExecutionMode)) {
    return value as SubagentExecutionMode;
  }
  throw new Error("execution_mode must be sync or background.");
}

export const SubagentTool = buildTool({
  name: "Subagent",
  description: `创建一个 sidechain session 来处理边界清晰的子任务。

用法：
- 只有在任务足够自包含、适合侧边调查或独立实现时才使用 Subagent。
- prompt 应清楚描述委派任务本身。
- title 是 sidechain session 的简短标签。
- context_mode 控制复制多少父上下文。
- 当父 session 不需要等待时，可以把 execution_mode 设为 background。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      prompt: {
        type: "string",
        description: "提供给 sidechain session 的自包含任务说明。"
      },
      title: {
        type: "string",
        description: "subagent session 的可选短标题。"
      },
      agent_type: {
        type: "string",
        enum: listAgentTypes(),
        description:
          "要创建的 Agent 类型。explorer 适合只读调查，worker 适合边界明确的实现，general-purpose 适合混合任务。"
      },
      context_mode: {
        type: "string",
        enum: CONTEXT_MODES,
        description:
          "要传递的父上下文：none、summary、recent 或 fork。explorer/general-purpose 默认是 summary，worker 默认是 recent。"
      },
      execution_mode: {
        type: "string",
        enum: EXECUTION_MODES,
        description: "sync 表示等待 handoff；background 表示立即返回 task id。"
      }
    },
    required: ["prompt"]
  },
  maxResultSizeChars: 8_000,
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): SubagentToolInput {
    const agentType = coerceOptionalString(input.agent_type, "agent_type") ?? "general-purpose";
    const parsedAgentType = parseAgentType(agentType);
    return {
      prompt: coerceRequiredString(input.prompt, "prompt"),
      title: coerceOptionalString(input.title, "title"),
      agent_type: parsedAgentType,
      context_mode: parseContextMode(
        coerceOptionalString(input.context_mode, "context_mode"),
        parsedAgentType
      ),
      execution_mode: parseExecutionMode(coerceOptionalString(input.execution_mode, "execution_mode"))
    };
  },
  getInputSummary(input): string {
    const title = input.title ? `${input.title}: ` : "";
    return `${title}${input.agent_type}/${input.context_mode}/${input.execution_mode}: ${input.prompt}`;
  },
  getStepTitle(input): string {
    return input.title ? `Spawn subagent ${input.title}` : "Spawn subagent";
  },
  async execute() {
    throw new Error("Subagent execution must go through the tool execution pipeline.");
  }
});
