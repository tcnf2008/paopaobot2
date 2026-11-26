import {
  type AppAccessPermission,
  isSimulatedToolCallText,
  sanitizeAssistantTextForDisplay,
  type ToolName
} from "@paopao/shared";
import type {
  ToolCallRecovery,
  QueryTurnBlock,
  QueryTurnDecision,
  QueryTurnToolCall,
  QueryTurnTrace,
  QueryTurnUsage
} from "./types.ts";
import { createToolPlanFromInput, getToolByName } from "../tooling/registry.ts";

export type AggregatedToolCall = {
  id: string | null;
  type: string | null;
  function: {
    name: string;
    arguments: string;
  };
};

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
  toolCalls: QueryTurnToolCall[],
  thinkingBlocks: Extract<QueryTurnBlock, { type: "thinking" }>[] = []
): QueryTurnBlock[] {
  return [
    ...thinkingBlocks,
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

function normalizeDecisionBlocks(
  providedBlocks: QueryTurnBlock[],
  toolCalls: QueryTurnToolCall[]
): QueryTurnBlock[] {
  if (toolCalls.length === 0) {
    return providedBlocks;
  }

  return providedBlocks.map((block) => {
    if (block.type === "text" || block.type === "thinking") {
      return block;
    }

    const indexById =
      block.toolCallId === null
        ? -1
        : toolCalls.findIndex((toolCall) => toolCall.id === block.toolCallId);
    const indexByPosition = toolCalls[block.toolCallIndex] ? block.toolCallIndex : -1;
    const indexByShape = toolCalls.findIndex(
      (toolCall) =>
        toolCall.name === block.toolName && toolCall.argumentsJson === block.argumentsJson
    );
    const normalizedIndex =
      indexById >= 0 ? indexById : indexByPosition >= 0 ? indexByPosition : indexByShape;
    if (normalizedIndex < 0) {
      return block;
    }

    const toolCall = toolCalls[normalizedIndex];
    return {
      ...block,
      toolCallIndex: normalizedIndex,
      toolCallId: block.toolCallId ?? toolCall.id,
      toolName: block.toolName || toolCall.name,
      argumentsJson: block.argumentsJson || toolCall.argumentsJson
    };
  });
}

function shouldRebuildBlocks(
  providedBlocks: QueryTurnBlock[] | undefined,
  toolCalls: QueryTurnToolCall[]
): boolean {
  if (!providedBlocks || providedBlocks.length === 0) {
    return true;
  }

  const containsSuppressedTextBlock = providedBlocks.some(
    (block) =>
      block.type === "text" &&
      (sanitizeAssistantTextForDisplay(block.text, toolCalls.length > 0) === null ||
        isSimulatedToolCallText(block.text))
  );
  if (containsSuppressedTextBlock) {
    return true;
  }

  if (toolCalls.length === 0) {
    return false;
  }

  const containsRawToolMarkup = providedBlocks.some(
    (block) =>
      block.type === "text" &&
      (/<arg_key>|<arg_value>|<tool_call>/i.test(block.text) ||
        sanitizeAssistantTextForDisplay(block.text, true) === null ||
        isSimulatedToolCallText(block.text))
  );
  if (containsRawToolMarkup) {
    return true;
  }

  const hasToolCallBlock = providedBlocks.some((block) => block.type === "tool_call");
  return !hasToolCallBlock;
}

function buildToolCallRecovery(input: {
  toolCallIndex: number;
  toolCallId: string | null;
  toolName: string;
  argumentsJson: string;
  errorCode: ToolCallRecovery["errorCode"];
  retryable: boolean;
  finishReason: string | null;
  errorText: string;
}): ToolCallRecovery {
  return {
    toolCallIndex: input.toolCallIndex,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    argumentsJson: input.argumentsJson,
    errorCode: input.errorCode,
    retryable: input.retryable,
    finishReason: input.finishReason,
    errorText: input.errorText
  };
}

function parseToolPlans(
  workspaceRoot: string,
  toolCalls: QueryTurnToolCall[],
  accessPermission: AppAccessPermission,
  toolPathScope: {
    allowedRoots?: string[];
    sessionDataDir?: string;
    sessionOutputDir?: string;
    sessionScratchDir?: string;
  },
  finishReason: string | null
) {
  const plans: ReturnType<typeof createToolPlanFromInput>[] = [];
  const plannedToolCalls: Array<{ toolCallIndex: number; plan: ReturnType<typeof createToolPlanFromInput> }> = [];
  const toolCallRecoveries: ToolCallRecovery[] = [];

  for (const [index, toolCall] of toolCalls.entries()) {
    const toolName = toolCall.name;
    try {
      getToolByName(toolName as ToolName);
    } catch {
      toolCallRecoveries.push(buildToolCallRecovery({
        toolCallIndex: index,
        toolCallId: toolCall.id,
        toolName,
        argumentsJson: toolCall.argumentsJson,
        errorCode: "unsupported_tool",
        retryable: false,
        finishReason,
        errorText:
          `Tool call for ${toolName} could not be executed because that tool is not available ` +
          "in this runtime. Choose a supported tool or respond to the user without calling it."
      }));
      continue;
    }

    const trimmedArguments = toolCall.argumentsJson.trim();
    let parsedArguments: Record<string, unknown> = {};
    if (trimmedArguments) {
      try {
        parsedArguments = JSON.parse(toolCall.argumentsJson) as Record<string, unknown>;
      } catch {
        const canRecoverFromTruncation =
          finishReason === "length" && index === toolCalls.length - 1;
        toolCallRecoveries.push(buildToolCallRecovery({
          toolCallIndex: index,
          toolCallId: toolCall.id,
          toolName,
          argumentsJson: toolCall.argumentsJson,
          errorCode: canRecoverFromTruncation
            ? "incomplete_tool_arguments"
            : "invalid_tool_arguments",
          retryable: true,
          finishReason,
          errorText: canRecoverFromTruncation
            ? `Tool call for ${toolName} could not be executed because its JSON arguments were ` +
              "truncated when the model hit the output length limit. " +
              "Re-issue the same tool call with complete JSON arguments. " +
              "If the payload is large, split the work into smaller steps, such as creating a " +
              "small file skeleton first and then using Edit to add the remaining content."
            : `Tool call for ${toolName} could not be executed because its JSON arguments were ` +
              "invalid. Re-issue the same tool call with complete, valid JSON arguments."
        }));
        continue;
      }
    } else if (finishReason === "length" && index === toolCalls.length - 1) {
      toolCallRecoveries.push(buildToolCallRecovery({
        toolCallIndex: index,
        toolCallId: toolCall.id,
        toolName,
        argumentsJson: toolCall.argumentsJson,
        errorCode: "incomplete_tool_arguments",
        retryable: true,
        finishReason,
        errorText:
          `Tool call for ${toolName} could not be executed because its arguments were cut off ` +
          "when the model hit the output length limit. " +
          "Re-issue the same tool call with complete JSON arguments. " +
          "If the payload is large, split the work into smaller steps."
      }));
      continue;
    }

    try {
      const plan = createToolPlanFromInput(toolName as ToolName, parsedArguments, {
        workspaceRoot,
        accessPermission,
        allowedRoots: toolPathScope.allowedRoots,
        sessionDataDir: toolPathScope.sessionDataDir,
        sessionOutputDir: toolPathScope.sessionOutputDir,
        sessionScratchDir: toolPathScope.sessionScratchDir
      });
      plans.push(plan);
      plannedToolCalls.push({
        toolCallIndex: index,
        plan
      });
    } catch (error) {
      toolCallRecoveries.push(buildToolCallRecovery({
        toolCallIndex: index,
        toolCallId: toolCall.id,
        toolName,
        argumentsJson: toolCall.argumentsJson,
        errorCode: "tool_argument_normalization_failed",
        retryable: true,
        finishReason,
        errorText:
          `Tool call for ${toolName} could not be executed because its arguments were not valid ` +
          `for this runtime: ${error instanceof Error ? error.message : "unknown error"}. ` +
          "Re-issue the same tool call with corrected arguments."
      }));
      continue;
    }
  }

  return {
    plans,
    plannedToolCalls,
    toolCallRecoveries
  };
}

function mergeTrace(
  trace: QueryTurnTrace,
  assistantText: string | null,
  toolCalls: QueryTurnToolCall[],
  plannedToolCalls: Array<{ toolCallIndex: number; plan: ReturnType<typeof createToolPlanFromInput> }>,
  blocks: QueryTurnBlock[],
  toolCallRecoveries: ToolCallRecovery[]
): QueryTurnTrace {
  return {
    ...trace,
    response: {
      ...trace.response,
      assistantText,
      selectedToolName: toolCalls[0]?.name ?? trace.response.selectedToolName,
      selectedArgumentsJson: toolCalls[0]?.argumentsJson ?? trace.response.selectedArgumentsJson,
      toolCalls,
      plannedToolCalls,
      blocks,
      toolCallRecoveries
    }
  };
}

export function buildQueryTurnDecisionFromToolCalls(input: {
  workspaceRoot: string;
  accessPermission?: AppAccessPermission;
  allowedRoots?: string[];
  sessionDataDir?: string;
  sessionOutputDir?: string;
  sessionScratchDir?: string;
  toolCalls: AggregatedToolCall[] | undefined;
  assistantText: string | null;
  thought?: string | null;
  finishReason: string | null;
  turnLabel: string;
  trace: QueryTurnTrace;
  blocks?: QueryTurnBlock[];
  usage?: QueryTurnUsage | null;
}): QueryTurnDecision {
  const structuredToolCalls = input.toolCalls?.filter((toolCall) => Boolean(toolCall.function.name)) ?? [];
  const toolCalls = mapQueryTurnToolCalls(structuredToolCalls);
  const assistantText = sanitizeAssistantTextForDisplay(input.assistantText, toolCalls.length > 0);
  const thinkingBlocks = (input.blocks ?? []).filter(
    (block): block is Extract<QueryTurnBlock, { type: "thinking" }> => block.type === "thinking"
  );
  const finalBlocks = shouldRebuildBlocks(input.blocks, toolCalls)
    ? buildDecisionBlocks(assistantText, toolCalls, thinkingBlocks)
    : normalizeDecisionBlocks(input.blocks ?? [], toolCalls);
  const { plans, plannedToolCalls, toolCallRecoveries } = parseToolPlans(
    input.workspaceRoot,
    toolCalls,
    input.accessPermission ?? "workspace_only",
    {
      allowedRoots: input.allowedRoots,
      sessionDataDir: input.sessionDataDir,
      sessionOutputDir: input.sessionOutputDir,
      sessionScratchDir: input.sessionScratchDir
    },
    input.finishReason
  );
  const trace = mergeTrace(
    input.trace,
    assistantText,
    toolCalls,
    plannedToolCalls,
    finalBlocks,
    toolCallRecoveries
  );

  return {
    plan: plans[0] ?? null,
    plans,
    turnLabel: input.turnLabel,
    finishReason: input.finishReason,
    assistantText,
    thought: input.thought ?? null,
    toolCallId: toolCalls[0]?.id ?? null,
    toolCalls,
    plannedToolCalls,
    blocks: finalBlocks,
    toolCallRecoveries,
    usage: input.usage ?? input.trace.response.usage ?? null,
    trace
  };
}

export function buildQueryTurnDecisionFromToolCall(input: {
  workspaceRoot: string;
  accessPermission?: AppAccessPermission;
  allowedRoots?: string[];
  sessionDataDir?: string;
  sessionOutputDir?: string;
  sessionScratchDir?: string;
  toolCall: AggregatedToolCall | undefined;
  assistantText: string | null;
  finishReason: string | null;
  turnLabel: string;
  trace: QueryTurnTrace;
}): QueryTurnDecision {
  return buildQueryTurnDecisionFromToolCalls({
    workspaceRoot: input.workspaceRoot,
    accessPermission: input.accessPermission ?? "workspace_only",
    allowedRoots: input.allowedRoots,
    sessionDataDir: input.sessionDataDir,
    sessionOutputDir: input.sessionOutputDir,
    sessionScratchDir: input.sessionScratchDir,
    toolCalls: input.toolCall ? [input.toolCall] : [],
    assistantText: input.assistantText,
    finishReason: input.finishReason,
    turnLabel: input.turnLabel,
    trace: input.trace
  });
}
