import { buildTool } from "../buildTool.ts";
import { coerceOptionalString, coerceRequiredString } from "../common.ts";
import { listAgentTypes, parseAgentType, type AgentType } from "../../agents/AgentRegistry.ts";

type SubagentToolInput = {
  prompt: string;
  title?: string;
  agent_type: AgentType;
};

export const SubagentTool = buildTool({
  name: "Subagent",
  description: `Spawn a sidechain session to work on a bounded subtask.

Usage:
- Use Subagent only for self-contained side investigations or implementation tasks.
- prompt should describe the delegated task clearly.
- title is a short label for the sidechain session.`,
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
    return {
      prompt: coerceRequiredString(input.prompt, "prompt"),
      title: coerceOptionalString(input.title, "title"),
      agent_type: parseAgentType(agentType)
    };
  },
  getInputSummary(input): string {
    const title = input.title ? `${input.title}: ` : "";
    return `${title}${input.agent_type}: ${input.prompt}`;
  },
  getStepTitle(input): string {
    return input.title ? `Spawn subagent ${input.title}` : "Spawn subagent";
  },
  async execute() {
    throw new Error("Subagent execution must go through the tool execution pipeline.");
  }
});
