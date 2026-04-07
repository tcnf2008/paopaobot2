import {
  parseTextualToolCallMarkup,
  sanitizeAssistantTextForDisplay,
  type ToolName
} from "@paopao/shared";
import path from "node:path";
import type {
  QueryTurnBlock,
  QueryTurnDecision,
  QueryTurnToolCall,
  QueryTurnTrace
} from "./types.ts";
import { tokenizeArgs } from "../tooling/common.ts";
import { createToolPlanFromInput, getToolByName } from "../tooling/registry.ts";
import type { ToolCallPlan } from "../tooling/types.ts";

export type AggregatedToolCall = {
  id: string | null;
  type: string | null;
  function: {
    name: string;
    arguments: string;
  };
};

function parseTextualToolCalls(
  workspaceRoot: string,
  text: string | null
): { toolCalls: AggregatedToolCall[]; blocks: QueryTurnBlock[] } {
  const parsedToolCall = parseTextualToolCallMarkup(text);
  const shorthandPlan = parsedToolCall
    ? null
    : parseCallingToolShorthand(workspaceRoot, text);
  if (!parsedToolCall && !shorthandPlan) {
    return { toolCalls: [], blocks: [] };
  }
  const toolName = parsedToolCall?.toolName ?? shorthandPlan!.toolName;
  const argumentsJson = parsedToolCall
    ? JSON.stringify(parsedToolCall.arguments)
    : shorthandPlan!.inputJson;

  return {
    toolCalls: [
      {
        id: null,
        type: "function",
        function: {
          name: toolName,
          arguments: argumentsJson
        }
      }
    ],
    blocks: [
      {
        type: "tool_call",
        toolCallIndex: 0,
        toolCallId: null,
        toolName,
        argumentsJson
      }
    ]
  };
}

function parseCallingToolShorthand(workspaceRoot: string, text: string | null): ToolCallPlan | null {
  const value = text?.trim() ?? "";
  if (!value) {
    return null;
  }

  const matched = /^Calling\s+([A-Za-z][A-Za-z0-9_]*)\s*:\s*([\s\S]+?)\s*$/i.exec(value);
  const toolName = matched?.[1] as ToolName | undefined;
  if (toolName !== "Read") {
    return null;
  }

  const argsText = (matched?.[2] ?? "")
    .replace(/<\/?(?:arg_value|arg_key|tool_call|tool_name)>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = tokenizeArgs(argsText);
  if (tokens.length === 0) {
    return null;
  }

  const input: Record<string, unknown> = {
    file_path: resolveDisplayPath(workspaceRoot, tokens[0])
  };
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--offset" || token === "--limit") {
      input[token.slice(2)] = tokens[index + 1];
      index += 1;
      continue;
    }
    return null;
  }

  return createToolPlanFromInput(toolName, input, {
    workspaceRoot
  });
}

function resolveDisplayPath(workspaceRoot: string, inputPath: string): string {
  if (path.isAbsolute(inputPath)) {
    return inputPath;
  }

  const workspaceRelativePath = path.resolve(workspaceRoot, inputPath);
  if (isPathInside(workspaceRoot, workspaceRelativePath)) {
    return workspaceRelativePath;
  }

  const cwdRelativePath = path.resolve(process.cwd(), inputPath);
  if (isPathInside(workspaceRoot, cwdRelativePath)) {
    return cwdRelativePath;
  }

  return inputPath;
}

function isPathInside(workspaceRoot: string, targetPath: string): boolean {
  const relativePath = path.relative(workspaceRoot, targetPath);
  return !relativePath.startsWith("..") && !path.isAbsolute(relativePath);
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

function buildDecisionBlocks(
  assistantText: string | null,
  toolCalls: QueryTurnToolCall[]
): QueryTurnBlock[] {
  return [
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
}

function shouldRebuildBlocks(
  providedBlocks: QueryTurnBlock[] | undefined,
  toolCalls: QueryTurnToolCall[]
): boolean {
  if (!providedBlocks || providedBlocks.length === 0) {
    return true;
  }

  if (toolCalls.length === 0) {
    return false;
  }

  const containsRawToolMarkup = providedBlocks.some(
    (block) =>
      block.type === "text" && /<arg_key>|<arg_value>|<tool_call>/i.test(block.text)
  );
  if (containsRawToolMarkup) {
    return true;
  }

  const hasToolCallBlock = providedBlocks.some((block) => block.type === "tool_call");
  return !hasToolCallBlock;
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
  const textualFallback = parseTextualToolCalls(input.workspaceRoot, input.assistantText);
  const effectiveToolCalls =
    structuredToolCalls.length > 0 ? structuredToolCalls : textualFallback?.toolCalls ?? [];
  const usedTextualFallback = structuredToolCalls.length === 0 && textualFallback.toolCalls.length > 0;
  const toolCalls = mapQueryTurnToolCalls(effectiveToolCalls);
  const assistantText = usedTextualFallback
    ? null
    : sanitizeAssistantTextForDisplay(input.assistantText, toolCalls.length > 0);
  const finalBlocks = shouldRebuildBlocks(input.blocks, toolCalls)
    ? buildDecisionBlocks(assistantText, toolCalls)
    : input.blocks ?? [];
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
