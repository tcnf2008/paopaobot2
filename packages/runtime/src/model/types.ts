import type { QueryProtocolMessage, QueryTurnPrompt } from "../planning/prompt.ts";
import type { ToolCallPlan } from "../tooling/types.ts";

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
  trace: QueryTurnTrace;
};

export type QueryTurnProviderRequest = {
  prompt: QueryTurnPrompt;
  workspaceRoot: string;
};

export interface QueryTurnProvider {
  readonly label: string;
  runTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision>;
}
