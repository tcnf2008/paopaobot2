import type { HarnessTranscriptMessage, AgentTurnPromptPackage } from "../planning/prompt.ts";
import type { ToolCallPlan } from "../tooling/types.ts";
import type { AssistantSummaryPromptPackage } from "../summary/prompt.ts";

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

export type SummaryRequestSummary = {
  provider: string;
  model: string;
  baseUrl: string;
  systemPrompt: string;
  userPrompt: string;
  toolRunsText: string;
};

export type SummaryResponseSummary = {
  finishReason: string | null;
  assistantText: string | null;
};

export type SummaryTrace = {
  request: SummaryRequestSummary;
  response: SummaryResponseSummary;
};

export type SummaryDecision = {
  summaryText: string;
  summarizerLabel: string;
  finishReason: string | null;
  trace: SummaryTrace;
};

export type SummaryProviderRequest = {
  promptPackage: AssistantSummaryPromptPackage;
};

export interface SummaryProvider {
  readonly label: string;
  summarize(input: SummaryProviderRequest): Promise<SummaryDecision>;
}
