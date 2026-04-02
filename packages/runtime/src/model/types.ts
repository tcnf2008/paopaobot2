import type { PlannerPromptPackage } from "../planning/prompt.ts";
import type { ToolCallPlan } from "../tooling/types.ts";

export type PlannerRequestSummary = {
  provider: string;
  model: string;
  baseUrl: string;
  workspaceRoot: string;
  systemPrompt: string;
  userPrompt: string;
  availableToolNames: string[];
  toolDefinitionsJson: string;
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
