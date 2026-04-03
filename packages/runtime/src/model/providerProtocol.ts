import type { ToolName } from "@paopao/shared";
import type { QueryTurnDecision, QueryTurnTrace } from "./types.ts";
import { createToolPlanFromInput, getToolByName } from "../tooling/registry.ts";

export type AggregatedToolCall = {
  id: string | null;
  type: string | null;
  function: {
    name: string;
    arguments: string;
  };
};

export function buildQueryTurnDecisionFromToolCall(input: {
  workspaceRoot: string;
  toolCall: AggregatedToolCall | undefined;
  assistantText: string | null;
  finishReason: string | null;
  turnLabel: string;
  trace: QueryTurnTrace;
}): QueryTurnDecision {
  const { toolCall } = input;
  if (!toolCall?.function.name) {
    return {
      plan: null,
      turnLabel: input.turnLabel,
      finishReason: input.finishReason,
      assistantText: input.assistantText,
      toolCallId: null,
      trace: input.trace
    };
  }

  const toolName = toolCall.function.name as ToolName;
  getToolByName(toolName);

  let parsedArguments: Record<string, unknown> = {};
  if (toolCall.function.arguments.trim()) {
    try {
      parsedArguments = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `Assistant turn returned invalid JSON arguments for ${toolName}: ${
          error instanceof Error ? error.message : "unknown error"
        }`
      );
    }
  }

  return {
    plan: createToolPlanFromInput(toolName, parsedArguments, {
      workspaceRoot: input.workspaceRoot
    }),
    turnLabel: input.turnLabel,
    finishReason: input.finishReason,
    assistantText: input.assistantText,
    toolCallId: toolCall.id,
    trace: input.trace
  };
}
