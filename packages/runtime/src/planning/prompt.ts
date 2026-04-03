import { getModelToolDefinitions } from "../tooling/registry.ts";
import type { ModelToolDefinition } from "../tooling/types.ts";

export type HarnessTranscriptMessage =
  | {
      role: "system" | "user";
      content: string;
    }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: {
          name: string;
          arguments: string;
        };
      }>;
    }
  | {
      role: "tool";
      tool_call_id: string;
      content: string;
    };

export type AgentTurnPromptPackage = {
  systemPrompt: string;
  userPrompt: string;
  iterationNo: number;
  tools: ModelToolDefinition[];
  toolDefinitionsJson: string;
  availableToolNames: string[];
  transcriptMessages: HarnessTranscriptMessage[];
  transcriptDebugText: string;
};

function buildAgentTurnSystemPrompt(toolNames: string[], workspaceRoot: string): string {
  return [
    "You are the assistant execution layer for paopaobot.",
    "Your job is to decide the next best assistant turn for the user's immediate request.",
    "Prefer direct tool execution over narration.",
    "Only use a tool when its parameters can be filled precisely from the request and current workspace context.",
    "Return at most one tool call.",
    "Use absolute paths for file-oriented tools.",
    "Use Read for reading exact file contents.",
    "Use Grep for searching across files before reading them.",
    "Use Bash for shell, git, build, test, and other terminal-native operations.",
    "If the request cannot be satisfied by one of the available tools, return no tool call.",
    `Workspace root: ${workspaceRoot}.`,
    `Available tools: ${toolNames.join(", ")}.`
  ].join("\n");
}

export function buildAgentTurnPromptPackage(input: {
  userPrompt: string;
  workspaceRoot: string;
  iterationNo: number;
  transcriptMessages: HarnessTranscriptMessage[];
}): AgentTurnPromptPackage {
  const tools = getModelToolDefinitions();
  const availableToolNames = tools.map((tool) => tool.name);
  const transcriptDebugText =
    input.transcriptMessages.length === 0
      ? "No transcript messages yet."
      : input.transcriptMessages
          .map((message, index) => `${index + 1}. ${message.role}`)
          .join("\n\n");
  const transcriptMessages: HarnessTranscriptMessage[] = [
    {
      role: "system",
      content: buildAgentTurnSystemPrompt(availableToolNames, input.workspaceRoot)
    },
    ...input.transcriptMessages
  ];

  return {
    systemPrompt: buildAgentTurnSystemPrompt(availableToolNames, input.workspaceRoot),
    userPrompt: input.userPrompt,
    iterationNo: input.iterationNo,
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
    availableToolNames,
    transcriptMessages,
    transcriptDebugText
  };
}

export function summarizeAgentTurnPromptPackage(promptPackage: AgentTurnPromptPackage): string {
  return `Assistant turn loaded ${promptPackage.tools.length} tools: ${promptPackage.availableToolNames.join(", ")}`;
}
