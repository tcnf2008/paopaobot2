import type { QueryProtocolMessage, QueryTurnPrompt } from "../planning/prompt.ts";
import type { ToolCallPlan } from "../tooling/types.ts";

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
  streamed: boolean;
};

export type QueryTurnTrace = {
  request: QueryTurnRequestSummary;
  response: QueryTurnResponseSummary;
};

export type QueryTurnDecision = {
  plan: ToolCallPlan | null;
  turnLabel: string;
  finishReason: string | null;
  assistantText: string | null;
  toolCallId: string | null;
  toolCalls?: Array<{
    id: string | null;
    name: string;
    argumentsJson: string;
  }>;
  trace: QueryTurnTrace;
};

export type QueryTurnProviderRequest = {
  prompt: QueryTurnPrompt;
  workspaceRoot: string;
  onStreamEvent?: (event: QueryTurnStreamEvent) => void;
};

export interface QueryTurnProvider {
  readonly label: string;
  runTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision>;
}
