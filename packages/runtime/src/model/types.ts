import type { HarnessTranscriptMessage, AgentTurnPromptPackage } from "../planning/prompt.ts";
import type { ToolCallPlan } from "../tooling/types.ts";

export type AgentTurnRequestSummary = {
  provider: string;
  model: string;
  baseUrl: string;
  workspaceRoot: string;
  iterationNo: number;
  systemPrompt: string;
  userPrompt: string;
  availableToolNames: string[];
  toolDefinitionsJson: string;
  transcriptDebugText: string;
  transcriptMessageCount: number;
  transcriptMessages: HarnessTranscriptMessage[];
};

export type AgentTurnResponseSummary = {
  finishReason: string | null;
  assistantText: string | null;
  selectedToolName: string | null;
  selectedArgumentsJson: string | null;
};

export type AgentTurnTrace = {
  request: AgentTurnRequestSummary;
  response: AgentTurnResponseSummary;
};

export type AgentTurnDecision = {
  plan: ToolCallPlan | null;
  turnLabel: string;
  finishReason: string | null;
  assistantText: string | null;
  toolCallId: string | null;
  trace: AgentTurnTrace;
};

export type AgentTurnProviderRequest = {
  promptPackage: AgentTurnPromptPackage;
  workspaceRoot: string;
};

export interface AgentTurnProvider {
  readonly label: string;
  runTurn(input: AgentTurnProviderRequest): Promise<AgentTurnDecision>;
}
