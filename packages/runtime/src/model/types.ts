import type { QueryProtocolMessage, QueryTurnPrompt } from "../planning/prompt.ts";
import type { ToolCallPlan } from "../tooling/types.ts";
import type { AppAccessPermission } from "@paopao/shared";

export type QueryTurnStreamEvent =
  | {
      type: "text_delta";
      textDelta: string;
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

export type QueryTurnResponseSummary = {
  finishReason: string | null;
  assistantText: string | null;
  selectedToolName: string | null;
  selectedArgumentsJson: string | null;
  toolCalls?: Array<{
    id: string | null;
    name: string;
    argumentsJson: string;
  }>;
  blocks?: QueryTurnBlock[];
  incompleteToolCalls?: IncompleteToolCallRecovery[];
  streamed: boolean;
  transportResponseStatus?: number | null;
  transportResponseBodyText?: string | null;
};

export type QueryTurnToolCall = {
  id: string | null;
  name: string;
  argumentsJson: string;
};

export type IncompleteToolCallRecovery = {
  toolCallIndex: number;
  toolCallId: string | null;
  toolName: string;
  argumentsJson: string;
  errorCode: "incomplete_tool_arguments";
  retryable: true;
  finishReason: string | null;
  errorText: string;
};

export type QueryTurnBlock =
  | {
      type: "text";
      text: string;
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
  toolCallId: string | null;
  toolCalls?: QueryTurnToolCall[];
  blocks?: QueryTurnBlock[];
  incompleteToolCalls?: IncompleteToolCallRecovery[];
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
  sessionId?: string | null;
  signal?: AbortSignal;
};

export interface QueryTurnProvider {
  readonly label: string;
  streamTurn(input: QueryTurnProviderRequest): AsyncIterable<QueryTurnProviderEvent>;
  runTurn?(input: QueryTurnProviderRequest): Promise<QueryTurnDecision>;
}
