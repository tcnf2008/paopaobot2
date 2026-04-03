import { buildTool } from "../buildTool.ts";
import { coerceOptionalString, coerceRequiredString } from "../common.ts";

type SubagentToolInput = {
  prompt: string;
  title?: string;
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
    return {
      prompt: coerceRequiredString(input.prompt, "prompt"),
      title: coerceOptionalString(input.title, "title")
    };
  },
  getInputSummary(input): string {
    return input.title ? `${input.title}: ${input.prompt}` : input.prompt;
  },
  getStepTitle(input): string {
    return input.title ? `Spawn subagent ${input.title}` : "Spawn subagent";
  },
  async execute() {
    throw new Error("Subagent execution must go through the tool execution pipeline.");
  }
});
