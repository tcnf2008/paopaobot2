import type { SessionContextUsageSnapshot } from "@paopao/shared";
import type { QueryProtocolMessage } from "../planning/prompt.ts";

const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const DEFAULT_RESERVED_OUTPUT_TOKENS = 8_192;
const DEFAULT_COMPACTION_BUFFER_TOKENS = 24_576;
const DEFAULT_COMPACT_SUMMARY_MAX_TOKENS = 4_096;
const CHARS_PER_TOKEN = 4;
export const ESTIMATED_TOKENS_PER_IMAGE = 1_600;

export type ContextBudgetSettings = {
  contextWindowTokens: number;
  reservedOutputTokens: number;
  compactionBufferTokens: number;
  compactSummaryMaxTokens: number;
  compactionTriggerTokens: number;
};

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function estimateTextTokens(value: string): number {
  if (!value) {
    return 0;
  }

  return Math.ceil(value.length / CHARS_PER_TOKEN);
}

export function readContextBudgetSettings(overrides: Partial<ContextBudgetSettings> = {}): ContextBudgetSettings {
  const contextWindowTokens =
    overrides.contextWindowTokens ??
    parsePositiveInt(process.env.PAOPAO_LLM_CONTEXT_WINDOW, DEFAULT_CONTEXT_WINDOW_TOKENS);
  const reservedOutputTokens =
    overrides.reservedOutputTokens ??
    parsePositiveInt(
      process.env.PAOPAO_COMPACT_RESERVED_OUTPUT_TOKENS,
      DEFAULT_RESERVED_OUTPUT_TOKENS
    );
  const compactionBufferTokens =
    overrides.compactionBufferTokens ??
    parsePositiveInt(
      process.env.PAOPAO_COMPACT_BUFFER_TOKENS,
      DEFAULT_COMPACTION_BUFFER_TOKENS
    );
  const compactSummaryMaxTokens =
    overrides.compactSummaryMaxTokens ??
    parsePositiveInt(
      process.env.PAOPAO_COMPACT_SUMMARY_MAX_TOKENS,
      DEFAULT_COMPACT_SUMMARY_MAX_TOKENS
    );
  const effectiveWindow = Math.max(1_024, contextWindowTokens - reservedOutputTokens);
  const compactionTriggerTokens =
    overrides.compactionTriggerTokens ??
    parsePositiveInt(
      process.env.PAOPAO_COMPACT_TRIGGER_TOKENS,
      Math.max(4_096, effectiveWindow - compactionBufferTokens)
    );

  return {
    contextWindowTokens,
    reservedOutputTokens,
    compactionBufferTokens,
    compactSummaryMaxTokens,
    compactionTriggerTokens: Math.min(compactionTriggerTokens, effectiveWindow)
  };
}

export function estimateQueryProtocolMessageTokens(message: QueryProtocolMessage): number {
  switch (message.role) {
    case "system":
      return estimateTextTokens(message.content) + 8;
    case "user": {
      if (typeof message.content === "string") {
        return estimateTextTokens(message.content) + 8;
      }
      let tokens = 8;
      for (const part of message.content) {
        if (part.type === "text") {
          tokens += estimateTextTokens(part.text);
        } else if (part.type === "image") {
          tokens += ESTIMATED_TOKENS_PER_IMAGE;
        }
      }
      return tokens;
    }
    case "tool":
      return estimateTextTokens(message.content) + estimateTextTokens(message.tool_call_id) + 12;
    case "assistant":
      return (
        estimateTextTokens(message.content ?? "") +
        (message.tool_calls ?? []).reduce(
          (sum, toolCall) =>
            sum +
            estimateTextTokens(toolCall.id) +
            estimateTextTokens(toolCall.function.name) +
            estimateTextTokens(toolCall.function.arguments) +
            12,
          0
        ) +
        8
      );
  }
}

export function estimateQueryProtocolMessagesTokens(messages: QueryProtocolMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateQueryProtocolMessageTokens(message), 0);
}

export function estimateQueryTurnContextUsage(input: {
  messages: QueryProtocolMessage[];
  toolDefinitionsJson: string;
  contextBudget: ContextBudgetSettings;
}): SessionContextUsageSnapshot {
  const usedTokens =
    estimateQueryProtocolMessagesTokens(input.messages) + estimateTextTokens(input.toolDefinitionsJson);
  const limitTokens = input.contextBudget.contextWindowTokens;
  const usagePercent = limitTokens > 0 ? (usedTokens / limitTokens) * 100 : 0;

  return {
    usedTokens,
    limitTokens,
    usagePercent,
    reservedOutputTokens: input.contextBudget.reservedOutputTokens,
    effectiveWindowTokens: Math.max(1_024, limitTokens - input.contextBudget.reservedOutputTokens)
  };
}
