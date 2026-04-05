import type { ToolName } from "@paopao/shared";
import type { QueryTurnDecision, QueryTurnTrace } from "./types.ts";
import { createToolPlanFromInput, getRuntimeTools, getToolByName } from "../tooling/registry.ts";

export type AggregatedToolCall = {
  id: string | null;
  type: string | null;
  function: {
    name: string;
    arguments: string;
  };
};

const KNOWN_TOOL_NAMES = new Set(getRuntimeTools().map((tool) => tool.name));

function parseToolNameFromText(text: string): string | null {
  const explicitNamePatterns = [
    /<tool_name>\s*([A-Za-z][A-Za-z0-9_]*)\s*<\/tool_name>/i,
    /\bCalling\s+([A-Za-z][A-Za-z0-9_]*)\b/i,
    /<arg_key>\s*([A-Za-z][A-Za-z0-9_]*)\s*<arg_key>/i
  ];

  for (const pattern of explicitNamePatterns) {
    const matched = pattern.exec(text);
    const candidate = matched?.[1] ?? null;
    if (candidate && KNOWN_TOOL_NAMES.has(candidate as ToolName)) {
      return candidate;
    }
  }

  return null;
}

function parseToolArgumentsFromText(text: string): Record<string, unknown> | null {
  const args: Record<string, unknown> = {};
  const pairPattern = /<arg_key>\s*([^<\r\n]+?)\s*<\/arg_key>\s*<arg_value>\s*([\s\S]*?)\s*<\/arg_value>/gi;
  let matched = false;

  for (const pair of text.matchAll(pairPattern)) {
    matched = true;
    const key = pair[1]?.trim();
    const value = pair[2]?.trim() ?? "";
    if (!key) {
      continue;
    }
    args[key] = value;
  }

  if (matched) {
    return args;
  }

  const jsonBlockMatch = /<tool_call>\s*(\{[\s\S]*\})\s*<\/tool_call>/i.exec(text);
  if (!jsonBlockMatch) {
    return null;
  }

  try {
    return JSON.parse(jsonBlockMatch[1]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseToolCallFromAssistantText(text: string | null): AggregatedToolCall | undefined {
  const trimmed = text?.trim();
  if (!trimmed || (!trimmed.includes("<arg_key>") && !trimmed.includes("<tool_call>"))) {
    return undefined;
  }

  const toolName = parseToolNameFromText(trimmed);
  const parsedArguments = parseToolArgumentsFromText(trimmed);
  if (!toolName || !parsedArguments) {
    return undefined;
  }

  return {
    id: null,
    type: "function",
    function: {
      name: toolName,
      arguments: JSON.stringify(parsedArguments)
    }
  };
}

function sanitizeAssistantText(text: string | null, toolCall: AggregatedToolCall | undefined): string | null {
  const trimmed = text?.trim() ?? "";
  if (!trimmed) {
    return null;
  }

  if (toolCall && /<arg_key>|<arg_value>|<tool_call>/i.test(trimmed)) {
    return null;
  }

  return trimmed;
}

export function buildQueryTurnDecisionFromToolCall(input: {
  workspaceRoot: string;
  toolCall: AggregatedToolCall | undefined;
  assistantText: string | null;
  finishReason: string | null;
  turnLabel: string;
  trace: QueryTurnTrace;
}): QueryTurnDecision {
  const toolCall = input.toolCall ?? parseToolCallFromAssistantText(input.assistantText);
  const assistantText = sanitizeAssistantText(input.assistantText, toolCall);
  const trace =
    toolCall && !input.toolCall
      ? {
          ...input.trace,
          response: {
            ...input.trace.response,
            selectedToolName: toolCall.function.name,
            selectedArgumentsJson: toolCall.function.arguments,
            toolCalls: [
              {
                id: toolCall.id,
                name: toolCall.function.name,
                argumentsJson: toolCall.function.arguments
              }
            ]
          }
        }
      : input.trace;
  if (!toolCall?.function.name) {
    return {
      plan: null,
      turnLabel: input.turnLabel,
      finishReason: input.finishReason,
      assistantText,
      toolCallId: null,
      toolCalls: [],
      trace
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
    assistantText,
    toolCallId: toolCall.id,
    toolCalls: [
      {
        id: toolCall.id,
        name: toolCall.function.name,
        argumentsJson: toolCall.function.arguments
      }
    ],
    trace
  };
}
