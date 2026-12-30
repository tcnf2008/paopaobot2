import { buildTool } from "../buildTool.ts";
import { coerceOptionalString, coerceRequiredString } from "../common.ts";
import {
  getAgentDefinition,
  listAgentTypes,
  parseAgentType,
  type AgentType
} from "../../agents/AgentRegistry.ts";
import type { SubagentContextMode, SubagentExecutionMode } from "../../agents/SubagentTypes.ts";

type SubagentToolInput = {
  prompt: string;
  title?: string;
  agent_type: AgentType;
  context_mode: SubagentContextMode;
  execution_mode: SubagentExecutionMode;
  expected_output?: string;
  acceptance_criteria?: string[];
  reason?: string;
  resume_session_id?: string;
};

const CONTEXT_MODES: SubagentContextMode[] = ["none", "summary", "recent", "fork"];
const EXECUTION_MODES: SubagentExecutionMode[] = ["sync", "background"];

function parseContextMode(value: string | undefined, agentType: AgentType): SubagentContextMode {
  if (!value) {
    return getAgentDefinition(agentType).defaultContextMode ?? "summary";
  }
  if (CONTEXT_MODES.includes(value as SubagentContextMode)) {
    return value as SubagentContextMode;
  }
  throw new Error("context_mode must be none, summary, recent, or fork.");
}

function parseExecutionMode(
  value: string | undefined,
  agentType: AgentType
): SubagentExecutionMode {
  if (!value) {
    return getAgentDefinition(agentType).defaultExecutionMode ?? "sync";
  }
  if (EXECUTION_MODES.includes(value as SubagentExecutionMode)) {
    return value as SubagentExecutionMode;
  }
  throw new Error("execution_mode must be sync or background.");
}

function normalizeStringArray(value: unknown, fieldName: string): string[] | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`${fieldName} must be an array of strings.`);
  }

  const normalized = value.map((item) => item.trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : undefined;
}

function buildDelegatedTaskPrompt(input: SubagentToolInput): string {
  const sections = [
    input.prompt,
    input.reason ? ["委派原因", input.reason].join("\n") : null,
    input.expected_output ? ["期望交付", input.expected_output].join("\n") : null,
    input.acceptance_criteria?.length
      ? ["验收标准", ...input.acceptance_criteria.map((item) => `- ${item}`)].join("\n")
      : null
  ].filter(Boolean);

  return sections.join("\n\n");
}

export const SubagentTool = buildTool({
  name: "Subagent",
  description: `创建一个 sidechain session 来处理边界清晰的子任务。

用法：
- 只有在任务足够自包含、适合侧边调查、独立实现、只读规划或独立验证时才使用 Subagent。
- 对简单、定向、少量本地搜索即可完成的工作，优先直接使用 Read / Grep / Glob，而不是创建 subagent。
- 不要把已经委派出去的搜索或验证再自己重复做一遍。
- prompt 应像 briefing 一位刚加入任务的同事：写清目标、已知事实、范围边界和期望交付物。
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
          "要创建的 Agent 类型。explorer 适合只读调查，worker 适合聚焦实现，planner 适合只读规划，verifier 适合独立验证，general-purpose 适合混合任务。"
      },
      context_mode: {
        type: "string",
        enum: CONTEXT_MODES,
        description:
          "要传递的父上下文：none、summary、recent 或 fork。默认值由 agent 类型决定。"
      },
      execution_mode: {
        type: "string",
        enum: EXECUTION_MODES,
        description: "sync 表示等待 handoff；background 表示立即返回 task id。"
      },
      expected_output: {
        type: "string",
        description: "可选。明确告诉 subagent 你希望它最终交付什么。"
      },
      acceptance_criteria: {
        type: "array",
        items: {
          type: "string"
        },
        description: "可选。适合 worker / verifier 的验收或检查清单。"
      },
      reason: {
        type: "string",
        description: "可选。为什么要委派这个子任务，而不是在主 session 里直接完成。"
      },
      resume_session_id: {
        type: "string",
        description: "可选。复用已存在的 sidechain session ID 继续追问或返工，而不是重新冷启动。"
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
      execution_mode: parseExecutionMode(
        coerceOptionalString(input.execution_mode, "execution_mode"),
        parsedAgentType
      ),
      expected_output: coerceOptionalString(input.expected_output, "expected_output"),
      acceptance_criteria: normalizeStringArray(input.acceptance_criteria, "acceptance_criteria"),
      reason: coerceOptionalString(input.reason, "reason"),
      resume_session_id: coerceOptionalString(input.resume_session_id, "resume_session_id")
    };
  },
  getInputSummary(input): string {
    const title = input.title ? `${input.title}: ` : "";
    const extras = [
      input.reason ? `reason=${input.reason}` : null,
      input.expected_output ? `expected=${input.expected_output}` : null,
      input.acceptance_criteria?.length
        ? `criteria=${input.acceptance_criteria.join(" | ")}`
        : null
    ].filter(Boolean);
    return [
      `${title}${input.agent_type}/${input.context_mode}/${input.execution_mode}: ${input.prompt}`,
      ...extras
    ].join(" ");
  },
  getStepTitle(input): string {
    return input.title ? `Spawn subagent ${input.title}` : "Spawn subagent";
  },
  async execute(input, context) {
    if (!context.spawnSubagent || !context.workspace || !context.session) {
      throw new Error("Subagent execution is not available in this runtime.");
    }

    const agentType = getAgentDefinition(input.agent_type).agentType;
    const taskPrompt = buildDelegatedTaskPrompt(input);
    const sidechain = await context.spawnSubagent({
      workspace: context.workspace,
      parentSession: context.session,
      delegationPrompt: input.prompt,
      taskPrompt,
      title: input.title,
      agentType,
      contextMode: input.context_mode,
      executionMode: input.execution_mode,
      reason: input.reason,
      expectedOutput: input.expected_output,
      acceptanceCriteria: input.acceptance_criteria,
      resumeSessionId: input.resume_session_id,
      signal: context.signal
    });

    const task = context.taskStore?.getTask(context.workspace.id, sidechain.taskId);
    if (task && context.onTaskUpdated) {
      context.onTaskUpdated(context.workspace.id, task);
    }

    if (sidechain.status === "running") {
      const preview = `Started ${agentType} background task ${sidechain.taskId}.`;
      return {
        rawOutputText: preview,
        preview,
        mimeType: "application/json",
        artifactKind: "task" as const,
        contextModifier: {
          latestSummary: preview
        },
        llmContent: {
          status: sidechain.status,
          child_session_id: sidechain.childSessionId,
          agent_type: agentType,
          task_id: sidechain.taskId,
          summary: sidechain.summary
        }
      };
    }

    return {
      rawOutputText: sidechain.summary,
      preview: sidechain.summary,
      mimeType: "text/plain",
      artifactKind: "task" as const,
      contextModifier: {
        latestSummary: sidechain.summary
      },
      llmContent: {
        status: sidechain.status,
        child_session_id: sidechain.childSessionId,
        agent_type: agentType,
        task_id: sidechain.taskId,
        summary: sidechain.summary,
        handoff: sidechain.handoff ?? null
      }
    };
  }
});
