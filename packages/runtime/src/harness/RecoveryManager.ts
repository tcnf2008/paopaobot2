import type { TaskCommandResult } from "@paopao/shared";
import type { Logger } from "pino";
import type { HarnessCheckpoint, HarnessPersistenceAdapter, TaskExecutionRecord } from "./types.ts";

export class RecoveryManager {
  constructor(
    private readonly persistence: HarnessPersistenceAdapter,
    private readonly logger: Logger
  ) {}

  prepareRetry(taskId: string): {
    execution: TaskExecutionRecord;
    retryCount: number;
  } {
    const execution = this.persistence.getTaskExecutionRecord(taskId);

    if (execution.status !== "failed") {
      throw new Error("Only failed tasks can be retried.");
    }

    this.logger.info(
      { taskId, latestRunId: execution.latestRunId, retryCount: execution.latestRunRetryCount + 1 },
      "Preparing task retry"
    );

    return {
      execution,
      retryCount: execution.latestRunRetryCount + 1
    };
  }

  prepareResume(taskId: string, userInput?: string): {
    execution: TaskExecutionRecord;
    checkpoint: HarnessCheckpoint;
    prompt: string;
    taskRunId: string;
  } {
    const execution = this.persistence.getTaskExecutionRecord(taskId);

    if (execution.status !== "waiting_user" && execution.status !== "blocked") {
      throw new Error("Only waiting or blocked tasks can be resumed.");
    }

    if (!execution.latestRunId || execution.latestRunStatus !== "suspended") {
      throw new Error("The latest task run is not resumable.");
    }

    if (!execution.latestRunCheckpointUri) {
      throw new Error("No checkpoint was found for this suspended task run.");
    }

    const checkpoint = this.persistence.readCheckpoint(execution.latestRunCheckpointUri);
    if (!checkpoint) {
      throw new Error("Failed to load the checkpoint for this task run.");
    }

    const trimmedUserInput = userInput?.trim();
    const prompt = trimmedUserInput
      ? `${checkpoint.prompt}\n\nAdditional user input:\n${trimmedUserInput}`
      : checkpoint.prompt;

    this.logger.info(
      {
        taskId,
        runId: execution.latestRunId,
        checkpointUri: execution.latestRunCheckpointUri,
        hasUserInput: Boolean(trimmedUserInput)
      },
      "Preparing task resume from checkpoint"
    );

    return {
      execution,
      checkpoint,
      prompt,
      taskRunId: execution.latestRunId
    };
  }

  toCommandResult(taskId: string, taskRunId: string): TaskCommandResult {
    return {
      taskId,
      taskRunId
    };
  }
}
