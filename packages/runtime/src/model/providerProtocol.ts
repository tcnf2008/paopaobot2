import type { ToolName } from "@paopao/shared";
import type {
  QueryTurnBlock,
  QueryTurnDecision,
  QueryTurnToolCall,
  QueryTurnTrace
} from "./types.ts";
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
    /<arg_key>\s*([A-Za-z][A-Za-z0-9_]*)\s*<\/arg_key>/i,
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
  const pairPattern =
    /<arg_key>\s*([^<\r\n]+?)\s*<\/arg_key>\s*<arg_value>\s*([\s\S]*?)\s*<\/arg_value>/gi;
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

function parseTextualToolCalls(
  text: string | null
): { toolCalls: AggregatedToolCall[]; blocks: QueryTurnBlock[] } {
  const trimmed = text?.trim();
  if (!trimmed || (!trimmed.includes("<arg_key>") && !trimmed.includes("<tool_call>"))) {
    return { toolCalls: [], blocks: [] };
  }

  const toolName = parseToolNameFromText(trimmed);
  const parsedArguments = parseToolArgumentsFromText(trimmed);
  if (!toolName || !parsedArguments) {
    return { toolCalls: [], blocks: [] };
  }

  return {
    toolCalls: [
      {
        id: null,
        type: "function",
        function: {
          name: toolName,
          arguments: JSON.stringify(parsedArguments)
        }
      }
    ],
    blocks: [
      {
        type: "tool_call",
        toolCallIndex: 0,
        toolCallId: null,
        toolName,
        argumentsJson: JSON.stringify(parsedArguments)
      }
    ]
  };
}

function sanitizeAssistantText(text: string | null, hasToolCalls: boolean): string | null {
  const trimmed = text?.trim() ?? "";
  if (!trimmed) {
    return null;
  }

  if (hasToolCalls && /<arg_key>|<arg_value>|<tool_call>/i.test(trimmed)) {
    return null;
  }

  return trimmed;
}

function mapQueryTurnToolCalls(toolCalls: AggregatedToolCall[]): QueryTurnToolCall[] {
  return toolCalls
    .filter((toolCall) => Boolean(toolCall.function.name))
    .map((toolCall) => ({
      id: toolCall.id,
      name: toolCall.function.name,
      argumentsJson: toolCall.function.arguments
    }));
}

function parseToolPlans(
  workspaceRoot: string,
  toolCalls: QueryTurnToolCall[]
) {
  return toolCalls.map((toolCall) => {
    const toolName = toolCall.name as ToolName;
    getToolByName(toolName);

    let parsedArguments: Record<string, unknown> = {};
    if (toolCall.argumentsJson.trim()) {
      try {
        parsedArguments = JSON.parse(toolCall.argumentsJson) as Record<string, unknown>;
      } catch (error) {
        throw new Error(
          `Assistant turn returned invalid JSON arguments for ${toolName}: ${
            error instanceof Error ? error.message : "unknown error"
          }`
        );
      }
    }

    return createToolPlanFromInput(toolName, parsedArguments, {
      workspaceRoot
    });
  });
}

function mergeTrace(
  trace: QueryTurnTrace,
  assistantText: string | null,
  toolCalls: QueryTurnToolCall[],
  blocks: QueryTurnBlock[]
): QueryTurnTrace {
  return {
    ...trace,
    response: {
      ...trace.response,
      assistantText,
      selectedToolName: toolCalls[0]?.name ?? trace.response.selectedToolName,
      selectedArgumentsJson: toolCalls[0]?.argumentsJson ?? trace.response.selectedArgumentsJson,
      toolCalls,
      blocks
    }
  };
}

export function buildQueryTurnDecisionFromToolCalls(input: {
  workspaceRoot: string;
  toolCalls: AggregatedToolCall[] | undefined;
  assistantText: string | null;
  finishReason: string | null;
  turnLabel: string;
  trace: QueryTurnTrace;
  blocks?: QueryTurnBlock[];
}): QueryTurnDecision {
  const structuredToolCalls = input.toolCalls?.filter((toolCall) => Boolean(toolCall.function.name)) ?? [];
  const textualFallback =
    structuredToolCalls.length === 0 ? parseTextualToolCalls(input.assistantText) : null;
  const effectiveToolCalls =
    structuredToolCalls.length > 0 ? structuredToolCalls : textualFallback?.toolCalls ?? [];
  const toolCalls = mapQueryTurnToolCalls(effectiveToolCalls);
  const assistantText = sanitizeAssistantText(input.assistantText, toolCalls.length > 0);
  const blocks =
    input.blocks && input.blocks.length > 0
      ? input.blocks
      : [
          ...(assistantText ? ([{ type: "text", text: assistantText }] as QueryTurnBlock[]) : []),
          ...toolCalls.map(
            (toolCall, index) =>
              ({
                type: "tool_call",
                toolCallIndex: index,
                toolCallId: toolCall.id,
                toolName: toolCall.name,
                argumentsJson: toolCall.argumentsJson
              }) satisfies QueryTurnBlock
          )
        ];
  const finalBlocks =
    blocks.length > 0 || !textualFallback?.blocks?.length
      ? blocks
      : textualFallback.blocks;
  const plans = parseToolPlans(input.workspaceRoot, toolCalls);
  const trace = mergeTrace(input.trace, assistantText, toolCalls, finalBlocks);

  return {
    plan: plans[0] ?? null,
    plans,
    turnLabel: input.turnLabel,
    finishReason: input.finishReason,
    assistantText,
    toolCallId: toolCalls[0]?.id ?? null,
    toolCalls,
    blocks: finalBlocks,
    trace
  };
}

export function buildQueryTurnDecisionFromToolCall(input: {
  workspaceRoot: string;
  toolCall: AggregatedToolCall | undefined;
  assistantText: string | null;
  finishReason: string | null;
  turnLabel: string;
  trace: QueryTurnTrace;
}): QueryTurnDecision {
  return buildQueryTurnDecisionFromToolCalls({
    workspaceRoot: input.workspaceRoot,
    toolCalls: input.toolCall ? [input.toolCall] : [],
    assistantText: input.assistantText,
    finishReason: input.finishReason,
    turnLabel: input.turnLabel,
    trace: input.trace
  });
}
