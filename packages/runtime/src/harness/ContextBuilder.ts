import {
  buildPlannerPromptPackage,
  type PlannerPromptPackage
} from "../planning/prompt.ts";
import {
  buildAssistantSummaryPromptPackage,
  type AssistantSummaryPromptPackage
} from "../summary/prompt.ts";
import type { CompletedToolRun } from "./types.ts";

export class ContextBuilder {
  buildPlannerContext(input: {
    userPrompt: string;
    workspaceRoot: string;
    iterationNo: number;
    priorToolResults: CompletedToolRun[];
  }): PlannerPromptPackage {
    return buildPlannerPromptPackage(input);
  }

  buildSummaryContext(input: {
    userPrompt: string;
    toolRuns: CompletedToolRun[];
  }): AssistantSummaryPromptPackage {
    return buildAssistantSummaryPromptPackage(input);
  }
}
