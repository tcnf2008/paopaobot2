import type { QueryProtocolMessage, QueryTurnPrompt } from "../planning/prompt.ts";
import type { ToolCallPlan } from "../tooling/types.ts";
import type { AppAccessPermission, ThinkingEffort } from "@paopao/shared";

export type QueryTurnStreamEvent =
  | {
      type: "text_delta";
      textDelta: string;
    }
  | {
      type: "thought_delta";
      thoughtDelta: string;
    }
  | {
      type: "tool_call_delta";
      toolCallIndex: number;
      toolCallId: string | null;
      toolName: string | null;
      argumentsDelta: string;
    }
  | {
      type: "block_snapshot";
      blocks: QueryTurnBlock[];
    }
  | {
      type: "completed";
      finishReason: string | null;
    };

export type QueryTurnRequestSummary = {
  provider: string;
  model: string;
  baseUrl: string;
  modelId?: string | null;
  thinkingEffort?: ThinkingEffort | null;
  workspaceRoot: string;
  iterationNo: number;
  systemPrompt: string;
  availableToolNames: string[];
  toolDefinitionsJson: string;
  transcriptDebugText: string;
  transcriptMessageCount: number;
  transcriptMessages: QueryProtocolMessage[];
  compacted: boolean;
  transportRequestBodyJson?: string;
};

export type QueryTurnUsage = {
  inputTokens: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
};

export type QueryTurnResponseSummary = {
  finishReason: string | null;
  assistantText: string | null;
  thought?: string | null;
  selectedToolName: string | null;
  selectedArgumentsJson: string | null;
  toolCalls?: Array<{
    id: string | null;
    name: string;
    argumentsJson: string;
  }>;
  plannedToolCalls?: QueryTurnPlannedToolCall[];
  blocks?: QueryTurnBlock[];
  toolCallRecoveries?: ToolCallRecovery[];
  usage?: QueryTurnUsage | null;
  streamed: boolean;
  transportResponseStatus?: number | null;
  transportResponseBodyText?: string | null;
};

export type QueryTurnToolCall = {
  id: string | null;
  name: string;
  argumentsJson: string;
};

export type QueryTurnPlannedToolCall = {
  toolCallIndex: number;
  plan: ToolCallPlan;
};

export type ToolCallRecovery = {
  toolCallIndex: number;
  toolCallId: string | null;
  toolName: string;
  argumentsJson: string;
  errorCode:
    | "incomplete_tool_arguments"
    | "invalid_tool_arguments"
    | "tool_argument_normalization_failed"
    | "unsupported_tool";
  retryable: boolean;
  finishReason: string | null;
  errorText: string;
};

export type QueryTurnBlock =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "thinking";
      thinking: string;
      signature?: string | null;
      redacted?: boolean;
      redactedData?: string | null;
    }
  | {
      type: "tool_call";
      toolCallIndex: number;
      toolCallId: string | null;
      toolName: string;
      argumentsJson: string;
    };

export type QueryTurnTrace = {
  request: QueryTurnRequestSummary;
  response: QueryTurnResponseSummary;
};

export type QueryTurnDecision = {
  plan: ToolCallPlan | null;
  plans?: ToolCallPlan[];
  turnLabel: string;
  finishReason: string | null;
  assistantText: string | null;
  thought?: string | null;
  toolCallId: string | null;
  toolCalls?: QueryTurnToolCall[];
  plannedToolCalls?: QueryTurnPlannedToolCall[];
  blocks?: QueryTurnBlock[];
  toolCallRecoveries?: ToolCallRecovery[];
  usage?: QueryTurnUsage | null;
  trace: QueryTurnTrace;
};

export type QueryTurnProviderEvent =
  | {
      type: "stream_event";
      event: QueryTurnStreamEvent;
    }
  | {
      type: "tool_call_completed";
      toolCallIndex: number;
      decision: QueryTurnDecision;
    }
  | {
      type: "decision";
      decision: QueryTurnDecision;
    };

export type QueryTurnProviderRequest = {
  prompt: QueryTurnPrompt;
  workspaceRoot: string;
  accessPermission: AppAccessPermission;
  allowedRoots?: string[];
  sessionDataDir?: string;
  sessionOutputDir?: string;
  sessionScratchDir?: string;
  sessionId?: string | null;
  signal?: AbortSignal;
};

export interface QueryTurnProvider {
  readonly label: string;
  streamTurn(input: QueryTurnProviderRequest): AsyncIterable<QueryTurnProviderEvent>;
  runTurn?(input: QueryTurnProviderRequest): Promise<QueryTurnDecision>;
}
