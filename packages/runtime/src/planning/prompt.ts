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
      tool_calls: Array<{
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

export type PlannerPromptPackage = {
  systemPrompt: string;
  userPrompt: string;
  iterationNo: number;
  tools: ModelToolDefinition[];
  toolDefinitionsJson: string;
  availableToolNames: string[];
  transcriptMessages: HarnessTranscriptMessage[];
  transcriptDebugText: string;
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
  workspaceRoot: string;
  iterationNo: number;
  priorToolResults: Array<{
    toolCallId: string;
    toolName: string;
    toolInputJson: string;
    toolInputSummary: string;
    toolPreview: string;
    toolLlmContent: Record<string, unknown>;
    outputArtifactId: string | null;
  }>;
}): PlannerPromptPackage {
  const tools = getModelToolDefinitions();
  const availableToolNames = tools.map((tool) => tool.name);
  const transcriptDebugText =
    input.priorToolResults.length === 0
      ? "No previous tool results yet."
      : input.priorToolResults
          .map(
            (toolResult, index) =>
              `Step ${index + 1}: ${toolResult.toolName}\nInput: ${toolResult.toolInputSummary}\nPreview:\n${toolResult.toolPreview}`
          )
          .join("\n\n");
  const transcriptMessages: HarnessTranscriptMessage[] = [
    {
      role: "system",
      content: buildPlannerSystemPrompt(availableToolNames)
    },
    {
      role: "user",
      content: [`Workspace root: ${input.workspaceRoot}`, "", `User request: ${input.userPrompt}`].join("\n")
    },
    ...input.priorToolResults.flatMap((toolResult) => [
      {
        role: "assistant" as const,
        content: null,
        tool_calls: [
          {
            id: toolResult.toolCallId,
            type: "function" as const,
            function: {
              name: toolResult.toolName,
              arguments: toolResult.toolInputJson
            }
          }
        ]
      },
      {
        role: "tool" as const,
        tool_call_id: toolResult.toolCallId,
        content: JSON.stringify(
          {
            tool_name: toolResult.toolName,
            tool_input_summary: toolResult.toolInputSummary,
            tool_preview: toolResult.toolPreview,
            tool_result: toolResult.toolLlmContent,
            output_artifact_id: toolResult.outputArtifactId
          },
          null,
          2
        )
      }
    ])
  ];

  return {
    systemPrompt: buildPlannerSystemPrompt(availableToolNames),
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

export function summarizePlannerPromptPackage(promptPackage: PlannerPromptPackage): string {
  return `Planner loaded ${promptPackage.tools.length} tools: ${promptPackage.availableToolNames.join(", ")}`;
}
