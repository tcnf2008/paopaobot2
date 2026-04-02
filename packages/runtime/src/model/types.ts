import type { HarnessTranscriptMessage, PlannerPromptPackage } from "../planning/prompt.ts";
import type { ToolCallPlan } from "../tooling/types.ts";
import type { AssistantSummaryPromptPackage } from "../summary/prompt.ts";

export type PlannerRequestSummary = {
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

export type PlannerResponseSummary = {
  finishReason: string | null;
  assistantText: string | null;
  selectedToolName: string | null;
  selectedArgumentsJson: string | null;
};

export type PlannerTrace = {
  request: PlannerRequestSummary;
  response: PlannerResponseSummary;
};

export type PlannerDecision = {
  plan: ToolCallPlan | null;
  plannerLabel: string;
  finishReason: string | null;
  assistantText: string | null;
  toolCallId: string | null;
  trace: PlannerTrace;
};

export type PlannerProviderRequest = {
  promptPackage: PlannerPromptPackage;
  workspaceRoot: string;
};

export interface PlannerProvider {
  readonly label: string;
  plan(input: PlannerProviderRequest): Promise<PlannerDecision>;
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
