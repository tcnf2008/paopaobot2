import { getModelToolDefinitions } from "../tooling/registry.ts";
import type { ModelToolDefinition } from "../tooling/types.ts";

export type PlannerPromptPackage = {
  systemPrompt: string;
  userPrompt: string;
  tools: ModelToolDefinition[];
  toolDefinitionsJson: string;
  availableToolNames: string[];
};

function buildPlannerSystemPrompt(toolNames: string[]): string {
  return [
    "You are the planning layer for paopaobot.",
    "Your job is to choose the single best tool call for the user's immediate request.",
    "Prefer direct tool execution over narration.",
    "Only use a tool when its parameters can be filled precisely from the request and current workspace context.",
    "Return at most one tool call.",
    "Use absolute paths for file-oriented tools.",
    "Use Read for reading exact file contents.",
    "Use Grep for searching across files before reading them.",
    "Use Bash for shell, git, build, test, and other terminal-native operations.",
    "If the request cannot be satisfied by one of the available tools, return no tool call.",
    `Available tools: ${toolNames.join(", ")}.`
  ].join("\n");
}

export function buildPlannerPromptPackage(input: {
  userPrompt: string;
}): PlannerPromptPackage {
  const tools = getModelToolDefinitions();
  const availableToolNames = tools.map((tool) => tool.name);

  return {
    systemPrompt: buildPlannerSystemPrompt(availableToolNames),
    userPrompt: input.userPrompt,
    tools,
    toolDefinitionsJson: JSON.stringify(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.input_schema
      })),
      null,
      2
    ),
    availableToolNames
  };
}

export function summarizePlannerPromptPackage(promptPackage: PlannerPromptPackage): string {
  return `Planner loaded ${promptPackage.tools.length} tools: ${promptPackage.availableToolNames.join(", ")}`;
}
