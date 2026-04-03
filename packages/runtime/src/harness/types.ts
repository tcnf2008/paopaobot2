import type {
  AttentionReason,
  ConversationMessageSnapshot,
  HarnessPhase,
  RuntimeEvent,
  TaskRunSnapshot,
  TaskRunStatus,
  TaskStatus,
  TaskStepKind,
  TaskStepSnapshot,
  TaskSummary,
  ToolInvocationSnapshot,
  TriggerSource
} from "@paopao/shared";
import type { ArtifactSnapshot } from "@paopao/shared";
import type { ToolCallPlan } from "../tooling/registry.ts";
import type { ToolExecutionOutput } from "../tooling/types.ts";

export type CompletedToolRun = {
  toolCallId: string;
  toolName: string;
  toolInputJson: string;
  toolInputSummary: string;
  toolPreview: string;
  toolLlmContent: Record<string, unknown>;
  outputArtifactId: string | null;
};

export type HarnessCheckpoint = {
  taskId: string;
  workspaceId: string;
  conversationId: string;
  prompt: string;
  reason: AttentionReason;
  message: string;
};

export type TaskExecutionRecord = {
  taskId: string;
  workspaceId: string;
  conversationId: string | null;
  goal: string;
  status: TaskStatus;
  latestRunId: string | null;
  latestRunStatus: TaskRunStatus | null;
  latestRunPhase: HarnessPhase | null;
  latestRunAttentionReason: AttentionReason | null;
  latestRunCheckpointUri: string | null;
  latestRunRetryCount: number;
};

export interface HarnessPersistenceAdapter {
  getWorkspaceRoot(workspaceId: string): string;
  getTaskExecutionRecord(taskId: string): TaskExecutionRecord;
  getTaskTranscriptMessages(input: {
    conversationId: string;
    taskId: string;
  }): ConversationMessageSnapshot[];
  getNextStepIndex(taskRunId: string): number;
  queueTask(taskId: string, triggerSource?: TriggerSource): TaskSummary;
  markTaskRunning(taskId: string): TaskSummary;
  markTaskAttention(input: {
    taskId: string;
    status: "waiting_user" | "blocked";
    reason: AttentionReason;
    message: string;
  }): TaskSummary;
  markTaskSucceeded(taskId: string, summaryText: string): TaskSummary;
  markTaskFailed(taskId: string, errorText: string): TaskSummary;
  createRun(input: {
    taskId: string;
    retryCount?: number;
    phase?: HarnessPhase;
    triggerPayload?: Record<string, unknown>;
  }): TaskRunSnapshot;
  resumeRun(input: {
    runId: string;
    phase?: HarnessPhase;
    triggerPayload?: Record<string, unknown>;
  }): TaskRunSnapshot;
  updateRun(input: {
    runId: string;
    status?: TaskRunStatus;
    phase?: HarnessPhase | null;
    attentionReason?: AttentionReason | null;
    checkpointUri?: string | null;
    retryCount?: number;
    endedAt?: string | null;
    triggerPayload?: Record<string, unknown> | null;
  }): TaskRunSnapshot;
  createStep(input: {
    taskId: string;
    taskRunId: string;
    stepIndex: number;
    kind: TaskStepKind;
    title: string;
  }): TaskStepSnapshot;
  updateStep(
    stepId: string,
    update: {
      status: TaskStepSnapshot["status"];
      outputPreview: string;
      outputData?: Record<string, unknown>;
    }
  ): TaskStepSnapshot;
  createToolInvocation(input: {
    taskId: string;
    taskRunId: string;
    stepId: string;
    plan: ToolCallPlan;
  }): ToolInvocationSnapshot;
  completeToolInvocationSuccess(input: {
    invocationId: string;
    toolUseId: string;
    taskId: string;
    taskRunId: string;
    workspaceId: string;
    plan: ToolCallPlan;
    result: ToolExecutionOutput;
    durationMs: number;
  }): { invocation: ToolInvocationSnapshot; artifact: ArtifactSnapshot | null };
  completeToolInvocationFailure(input: {
    invocationId: string;
    errorText: string;
    durationMs: number;
  }): ToolInvocationSnapshot;
  insertConversationMessage(input: {
    conversationId: string;
    taskId: string | null;
    role: ConversationMessageSnapshot["role"];
    messageType: ConversationMessageSnapshot["messageType"];
    contentText: string;
    contentJson?: Record<string, unknown>;
  }): ConversationMessageSnapshot;
  emitEvent(event: Omit<RuntimeEvent, "eventId" | "occurredAt">): void;
  writeCheckpoint(runId: string, checkpoint: HarnessCheckpoint): string;
  readCheckpoint(checkpointUri: string): HarnessCheckpoint | null;
}
