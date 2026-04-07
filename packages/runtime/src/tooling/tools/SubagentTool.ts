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
  description: `Spawn a sidechain session to work on a bounded subtask.

Usage:
- Use Subagent only for self-contained side investigations or implementation tasks.
- prompt should describe the delegated task clearly.
- title is a short label for the sidechain session.
- context_mode controls how much parent context is copied.
- execution_mode can be background when the parent session should continue without waiting.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      prompt: {
        type: "string",
        description: "Self-contained instruction for the sidechain session."
      },
      title: {
        type: "string",
        description: "Optional short title for the subagent session."
      },
      agent_type: {
        type: "string",
        enum: listAgentTypes(),
        description:
          "Agent type to spawn. Use explorer for read-only investigation, worker for bounded implementation, general-purpose for mixed tasks."
      },
      context_mode: {
        type: "string",
        enum: CONTEXT_MODES,
        description:
          "Parent context to pass: none, summary, recent, or fork. Defaults to summary for explorer/general-purpose and recent for worker."
      },
      execution_mode: {
        type: "string",
        enum: EXECUTION_MODES,
        description: "Use sync to wait for a handoff, or background to return a task id immediately."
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
