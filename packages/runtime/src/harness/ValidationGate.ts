import type { Logger } from "pino";
import type { HarnessPersistenceAdapter } from "./types.ts";

export class ValidationGate {
  constructor(
    private readonly persistence: HarnessPersistenceAdapter,
    private readonly logger: Logger
  ) {}

  async finalizeRun(input: {
    workspaceId: string;
    conversationId: string;
    taskId: string;
    taskRunId: string;
    userPrompt: string;
    harnessFinalText: string | null;
    nextStepIndex: number;
    resumedFromCheckpoint: boolean;
  }): Promise<{ summaryText: string; nextStepIndex: number }> {
    if (!input.harnessFinalText?.trim()) {
      this.logger.error(
        { taskId: input.taskId, runId: input.taskRunId, conversationId: input.conversationId },
        "Validation gate requires final assistant text"
      );
      throw new Error("Agent loop did not produce a final assistant response.");
    }

    const summaryStep = this.persistence.createStep({
      taskId: input.taskId,
      taskRunId: input.taskRunId,
      stepIndex: input.nextStepIndex,
      kind: "commit",
      title: "Finalize assistant result"
    });
    this.persistence.emitEvent({
      eventType: "task.step.created",
      workspaceId: input.workspaceId,
      payload: { step: summaryStep }
    });

    const finalSummaryText = input.harnessFinalText.trim();
    const completedSummaryStep = this.persistence.updateStep(summaryStep.id, {
      status: "succeeded",
      outputPreview: finalSummaryText,
      outputData: {
        final_text_source: "agent_loop",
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
