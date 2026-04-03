import type { Logger } from "pino";
import type { SummaryTrace } from "../model/types.ts";
import { ModelGateway } from "../model/gateway.ts";
import type { HarnessPersistenceAdapter } from "./types.ts";
import { ContextBuilder } from "./ContextBuilder.ts";
import type { CompletedToolRun } from "./types.ts";

function buildFallbackSummary(input: {
  toolRuns: Array<{
    toolName: string;
    toolInputSummary: string;
    toolPreview: string;
  }>;
}): string {
  if (input.toolRuns.length === 0) {
    return "No tool result is available.";
  }

  if (input.toolRuns.length === 1) {
    const firstRun = input.toolRuns[0];
    return [
      `Executed ${firstRun.toolName} successfully.`,
      `Input: ${firstRun.toolInputSummary}`,
      "Preview:",
      firstRun.toolPreview || "(no output)"
    ].join("\n");
  }

  const lastRun = input.toolRuns[input.toolRuns.length - 1];
  return [
    `Completed ${input.toolRuns.length} tool calls.`,
    `Last tool: ${lastRun.toolName}`,
    `Last input: ${lastRun.toolInputSummary}`,
    "Latest preview:",
    lastRun.toolPreview || "(no output)"
  ].join("\n");
}

export class ValidationGate {
  constructor(
    private readonly persistence: HarnessPersistenceAdapter,
    private readonly modelGateway: ModelGateway,
    private readonly contextBuilder: ContextBuilder,
    private readonly logger: Logger
  ) {}

  async finalizeRun(input: {
    workspaceId: string;
    taskId: string;
    taskRunId: string;
    userPrompt: string;
    completedToolRuns: CompletedToolRun[];
    harnessFinalText: string | null;
    nextStepIndex: number;
    resumedFromCheckpoint: boolean;
  }): Promise<{ summaryText: string; nextStepIndex: number }> {
    if (input.completedToolRuns.length === 0 && !input.harnessFinalText) {
      throw new Error("No tool call was executed.");
    }

    const summaryStep = this.persistence.createStep({
      taskId: input.taskId,
      taskRunId: input.taskRunId,
      stepIndex: input.nextStepIndex,
      kind: "summary",
      title: "Return execution summary"
    });
    this.persistence.emitEvent({
      eventType: "task.step.created",
      workspaceId: input.workspaceId,
      payload: { step: summaryStep }
    });

    let summaryTrace: SummaryTrace | null = null;
    let summaryStatusLine = "Summary: fallback template";
    let summaryText = input.harnessFinalText;

    if (summaryText) {
      summaryStatusLine = "Summary: harness final text";
    } else {
      summaryText = buildFallbackSummary({
        toolRuns: input.completedToolRuns.map((toolRun) => ({
          toolName: toolRun.toolName,
          toolInputSummary: toolRun.toolInputSummary,
          toolPreview: toolRun.toolPreview
        }))
      });

      try {
        const summaryPromptPackage = this.contextBuilder.buildSummaryContext({
          userPrompt: input.userPrompt,
          toolRuns: input.completedToolRuns
        });
        const summaryDecision = await this.modelGateway.summarizeToolResult({
          promptPackage: summaryPromptPackage
        });

        if (summaryDecision) {
          summaryText = summaryDecision.summaryText;
          summaryTrace = summaryDecision.trace;
          summaryStatusLine = `Summary: ${summaryDecision.summarizerLabel}`;
        }
      } catch (error) {
        summaryStatusLine = `Summary: LLM unavailable, fell back to template (${error instanceof Error ? error.message : "unknown error"})`;
        this.logger.warn(
          { taskId: input.taskId, runId: input.taskRunId, err: error },
          "Validation gate fell back to summary template"
        );
      }
    }

    const finalSummaryText = summaryText ?? "Task completed.";
    const completedSummaryStep = this.persistence.updateStep(summaryStep.id, {
      status: "succeeded",
      outputPreview: finalSummaryText,
      outputData: {
        summary_status: summaryStatusLine,
        summary_trace: summaryTrace,
        resumed_from_checkpoint: input.resumedFromCheckpoint
      }
    });
    this.persistence.emitEvent({
      eventType: "task.step.updated",
      workspaceId: input.workspaceId,
      payload: { step: completedSummaryStep }
    });

    return {
      summaryText: finalSummaryText,
      nextStepIndex: input.nextStepIndex + 1
    };
  }
}
