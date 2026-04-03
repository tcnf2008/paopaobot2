import type {
  AttentionReason,
  ConversationMessageSnapshot,
  HarnessPhase,
  TaskRunSnapshot,
  TaskSummary,
  TriggerSource
} from "@paopao/shared";
import type { Logger } from "pino";
import type { HarnessCheckpoint, HarnessPersistenceAdapter } from "./types.ts";

export class CommitPipeline {
  constructor(
    private readonly persistence: HarnessPersistenceAdapter,
    private readonly logger: Logger
  ) {}

  queueTask(taskId: string, triggerSource?: TriggerSource): TaskSummary {
    const task = this.persistence.queueTask(taskId, triggerSource);
    this.logger.info({ taskId, triggerSource: triggerSource ?? null }, "Task queued");
    this.persistence.emitEvent({
      eventType: "task.updated",
      workspaceId: task.workspaceId,
      payload: { task }
    });
    return task;
  }

  startNewRun(input: {
    taskId: string;
    workspaceId: string;
    retryCount?: number;
    triggerPayload?: Record<string, unknown>;
  }): { task: TaskSummary; taskRun: TaskRunSnapshot } {
    const task = this.persistence.markTaskRunning(input.taskId);
    this.logger.info(
      { taskId: input.taskId, workspaceId: input.workspaceId, retryCount: input.retryCount ?? 0 },
      "Starting new task run"
    );
    this.persistence.emitEvent({
      eventType: "task.updated",
      workspaceId: input.workspaceId,
      payload: { task }
    });

    const taskRun = this.persistence.createRun({
      taskId: input.taskId,
      retryCount: input.retryCount,
      phase: "context_loading",
      triggerPayload: input.triggerPayload
    });

    this.persistence.emitEvent({
      eventType: "task.run.created",
      workspaceId: input.workspaceId,
      payload: { taskRun }
    });

    return { task, taskRun };
  }

  resumeRun(input: {
    taskId: string;
    runId: string;
    workspaceId: string;
    triggerPayload?: Record<string, unknown>;
  }): { task: TaskSummary; taskRun: TaskRunSnapshot } {
    const task = this.persistence.markTaskRunning(input.taskId);
    this.logger.info(
      { taskId: input.taskId, runId: input.runId, workspaceId: input.workspaceId },
      "Resuming suspended task run"
    );
    this.persistence.emitEvent({
      eventType: "task.updated",
      workspaceId: input.workspaceId,
      payload: { task }
    });

    const taskRun = this.persistence.resumeRun({
      runId: input.runId,
      phase: "context_loading",
      triggerPayload: input.triggerPayload
    });

    this.persistence.emitEvent({
      eventType: "task.run.updated",
      workspaceId: input.workspaceId,
      payload: { taskRun }
    });

    return { task, taskRun };
  }

  updateRunPhase(workspaceId: string, runId: string, phase: HarnessPhase): TaskRunSnapshot {
    const taskRun = this.persistence.updateRun({ runId, phase });
    this.logger.debug({ taskId: taskRun.taskId, runId, phase }, "Task run phase updated");
    this.persistence.emitEvent({
      eventType: "task.run.updated",
      workspaceId,
      payload: { taskRun }
    });
    return taskRun;
  }

  suspendForAttention(input: {
    taskId: string;
    runId: string;
    workspaceId: string;
    status: "waiting_user" | "blocked";
    reason: AttentionReason;
    message: string;
    checkpoint: HarnessCheckpoint;
  }): { task: TaskSummary; taskRun: TaskRunSnapshot } {
    const checkpointUri = this.persistence.writeCheckpoint(input.runId, input.checkpoint);
    this.logger.warn(
      {
        taskId: input.taskId,
        runId: input.runId,
        status: input.status,
        reason: input.reason,
        checkpointUri
      },
      "Task suspended and waiting for attention"
    );
    const taskRun = this.persistence.updateRun({
      runId: input.runId,
      status: "suspended",
      phase: input.status === "waiting_user" ? "waiting_user" : "blocked",
      attentionReason: input.reason,
      checkpointUri
    });
    const task = this.persistence.markTaskAttention({
      taskId: input.taskId,
      status: input.status,
      reason: input.reason,
      message: input.message
    });

    this.persistence.emitEvent({
      eventType: "task.run.updated",
      workspaceId: input.workspaceId,
      payload: { taskRun }
    });
    this.persistence.emitEvent({
      eventType: "task.updated",
      workspaceId: input.workspaceId,
      payload: { task }
    });
    this.persistence.emitEvent({
      eventType: "task.attention.required",
      workspaceId: input.workspaceId,
      payload: {
        task,
        taskRun,
        message: input.message
      }
    });

    return { task, taskRun };
  }

  completeSuccess(input: {
    taskId: string;
    runId: string;
    workspaceId: string;
    summaryText: string;
    conversationId: string;
  }): ConversationMessageSnapshot {
    this.updateRunPhase(input.workspaceId, input.runId, "persisting");
    this.logger.info({ taskId: input.taskId, runId: input.runId }, "Task completed successfully");

    const taskRun = this.persistence.updateRun({
      runId: input.runId,
      status: "succeeded",
      phase: "completed",
      attentionReason: null,
      checkpointUri: null
    });
    this.persistence.emitEvent({
      eventType: "task.run.updated",
      workspaceId: input.workspaceId,
      payload: { taskRun }
    });

    const task = this.persistence.markTaskSucceeded(input.taskId, input.summaryText);
    this.persistence.emitEvent({
      eventType: "task.updated",
      workspaceId: input.workspaceId,
      payload: { task }
    });

    return this.publishConversationMessage({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      taskId: input.taskId,
      role: "assistant",
      messageType: "summary",
      contentText: input.summaryText
    });
  }

  completeFailure(input: {
    taskId: string;
    runId: string;
    workspaceId: string;
    errorText: string;
    conversationId: string;
  }): ConversationMessageSnapshot {
    this.logger.error(
      { taskId: input.taskId, runId: input.runId, errorText: input.errorText },
      "Task failed"
    );
    const taskRun = this.persistence.updateRun({
      runId: input.runId,
      status: "failed",
      phase: "completed",
      attentionReason: null
    });
    this.persistence.emitEvent({
      eventType: "task.run.updated",
      workspaceId: input.workspaceId,
      payload: { taskRun }
    });

    const task = this.persistence.markTaskFailed(input.taskId, input.errorText);
    this.persistence.emitEvent({
      eventType: "task.updated",
      workspaceId: input.workspaceId,
      payload: { task }
    });

    return this.publishConversationMessage({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      taskId: input.taskId,
      role: "assistant",
      messageType: "summary",
      contentText: `Task failed.\n${input.errorText}`
    });
  }

  publishConversationMessage(input: {
    workspaceId: string;
    conversationId: string;
    taskId: string | null;
    role: ConversationMessageSnapshot["role"];
    messageType: ConversationMessageSnapshot["messageType"];
    contentText: string;
    contentJson?: Record<string, unknown>;
  }): ConversationMessageSnapshot {
    const message = this.persistence.insertConversationMessage({
      conversationId: input.conversationId,
      taskId: input.taskId,
      role: input.role,
      messageType: input.messageType,
      contentText: input.contentText,
      contentJson: input.contentJson
    });

    this.persistence.emitEvent({
      eventType: "conversation.message.created",
      workspaceId: input.workspaceId,
      payload: { message }
    });

    return message;
  }
}
