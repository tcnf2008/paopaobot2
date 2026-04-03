import { DatabaseSync } from "node:sqlite";
import type {
  AttentionReason,
  ArtifactSnapshot,
  HarnessPhase,
  TaskRunSnapshot,
  TaskRunStatus,
  TaskStepSnapshot,
  TaskSummary,
  ToolInvocationSnapshot,
  TriggerSource
} from "@paopao/shared";
import { getToolByName, shouldPersistToolResult, type ToolCallPlan } from "../tooling/registry.ts";
import type { ToolExecutionOutput } from "../tooling/types.ts";
import { ArtifactStore } from "./ArtifactStore.ts";
import {
  mapRun,
  mapStep,
  mapTask,
  mapToolInvocation,
  type TaskRow,
  type TaskRunRow,
  type TaskStepRow,
  type ToolInvocationRow
} from "./sqliteMappers.ts";

type TaskCommandStoreOptions = {
  db: DatabaseSync;
  createId: (prefix: string) => string;
  nowIso: () => string;
  artifactStore: ArtifactStore;
};

export class TaskCommandStore {
  constructor(private readonly options: TaskCommandStoreOptions) {}

  private get db(): DatabaseSync {
    return this.options.db;
  }

  insertConversationMessage(input: {
    conversationId: string;
    taskId: string | null;
    role: "user" | "assistant" | "system" | "tool";
    messageType: "text" | "event" | "tool_use" | "tool_result" | "summary";
    contentText: string;
    contentJson?: Record<string, unknown>;
  }) {
    const now = this.options.nowIso();
    const nextSequence =
      (this.db
        .prepare(
          `
            SELECT COALESCE(MAX(sequence_no), 0) + 1 AS next_sequence
            FROM conversation_messages
            WHERE conversation_id = ?
          `
        )
        .get(input.conversationId) as { next_sequence: number }).next_sequence;

    const messageId = this.options.createId("msg");

    this.db
      .prepare(
        `
          INSERT INTO conversation_messages (
            id,
            conversation_id,
            task_id,
            sequence_no,
            role,
            message_type,
            content_text,
            content_json,
            created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .run(
        messageId,
        input.conversationId,
        input.taskId,
        nextSequence,
        input.role,
        input.messageType,
        input.contentText,
        input.contentJson ? JSON.stringify(input.contentJson) : null,
        now
      );

    this.db
      .prepare(
        `
          UPDATE conversations
          SET last_message_at = ?, updated_at = ?
          WHERE id = ?
        `
      )
      .run(now, now, input.conversationId);

    return {
      id: messageId,
      conversationId: input.conversationId,
      taskId: input.taskId,
      sequenceNo: nextSequence,
      role: input.role,
      messageType: input.messageType,
      contentText: input.contentText,
      contentJson: input.contentJson ?? null,
      createdAt: now
    };
  }

  createTask(input: {
    workspaceId: string;
    conversationId: string;
    goal: string;
    title: string;
  }): TaskSummary {
    const now = this.options.nowIso();
    const taskId = this.options.createId("task");

    this.db
      .prepare(
        `
          INSERT INTO tasks (
            id,
            workspace_id,
            conversation_id,
            title,
            goal,
            status,
            execution_mode,
            trigger_source,
            assignee_agent,
            created_at,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?, 'queued', 'interactive', 'conversation', 'Coordinator', ?, ?)
        `
      )
      .run(taskId, input.workspaceId, input.conversationId, input.title, input.goal, now, now);

    const row = this.getTaskRow(taskId);
    return mapTask(row);
  }

  createRun(input: {
    taskId: string;
    retryCount?: number;
    phase?: HarnessPhase;
    triggerPayload?: Record<string, unknown>;
  }): TaskRunSnapshot {
    const now = this.options.nowIso();
    const attemptNo =
      (this.db
        .prepare(
          `
            SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next_attempt
            FROM task_runs
            WHERE task_id = ?
          `
        )
        .get(input.taskId) as { next_attempt: number }).next_attempt;

    const runId = this.options.createId("run");
    this.db
      .prepare(
        `
          INSERT INTO task_runs (
            id,
            task_id,
            attempt_no,
            status,
            harness_phase,
            retry_count,
            trigger_payload_json,
            last_heartbeat_at,
            started_at,
            created_at
          )
          VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)
        `
      )
      .run(
        runId,
        input.taskId,
        attemptNo,
        input.phase ?? "context_loading",
        input.retryCount ?? 0,
        input.triggerPayload ? JSON.stringify(input.triggerPayload) : null,
        now,
        now,
        now
      );

    return this.getRun(runId);
  }

  resumeRun(input: {
    runId: string;
    phase?: HarnessPhase;
    triggerPayload?: Record<string, unknown>;
  }): TaskRunSnapshot {
    return this.updateRun({
      runId: input.runId,
      status: "running",
      phase: input.phase ?? "context_loading",
      attentionReason: null,
      triggerPayload: input.triggerPayload ?? { resumedFromCheckpoint: true }
    });
  }

  updateRun(input: {
    runId: string;
    status?: TaskRunStatus;
    phase?: HarnessPhase | null;
    attentionReason?: AttentionReason | null;
    checkpointUri?: string | null;
    retryCount?: number;
    endedAt?: string | null;
    triggerPayload?: Record<string, unknown> | null;
  }): TaskRunSnapshot {
    const now = this.options.nowIso();

    this.db
      .prepare(
        `
          UPDATE task_runs
          SET status = COALESCE(?, status),
              harness_phase = COALESCE(?, harness_phase),
              attention_reason = ?,
              checkpoint_uri = ?,
              retry_count = COALESCE(?, retry_count),
              ended_at = ?,
              trigger_payload_json = COALESCE(?, trigger_payload_json),
              last_heartbeat_at = ?
          WHERE id = ?
        `
      )
      .run(
        input.status ?? null,
        input.phase ?? null,
        input.attentionReason ?? null,
        input.checkpointUri ?? null,
        input.retryCount ?? null,
        input.endedAt ?? (input.status && input.status !== "running" ? now : null),
        input.triggerPayload === undefined
          ? null
          : input.triggerPayload === null
            ? null
            : JSON.stringify(input.triggerPayload),
        now,
        input.runId
      );

    return this.getRun(input.runId);
  }

  createStep(input: {
    taskId: string;
    taskRunId: string;
    stepIndex: number;
    kind: TaskStepSnapshot["kind"];
    title: string;
  }): TaskStepSnapshot {
    const now = this.options.nowIso();
    const stepId = this.options.createId("step");

    this.db
      .prepare(
        `
          INSERT INTO task_steps (
            id,
            task_run_id,
            task_id,
            step_index,
            kind,
            title,
            status,
            started_at,
            created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)
        `
      )
      .run(stepId, input.taskRunId, input.taskId, input.stepIndex, input.kind, input.title, now, now);

    return {
      id: stepId,
      taskId: input.taskId,
      taskRunId: input.taskRunId,
      stepIndex: input.stepIndex,
      kind: input.kind,
      title: input.title,
      status: "running",
      outputPreview: null,
      startedAt: now,
      endedAt: null
    };
  }

  updateStep(
    stepId: string,
    update: {
      status: TaskStepSnapshot["status"];
      outputPreview: string;
      outputData?: Record<string, unknown>;
    }
  ): TaskStepSnapshot {
    const now = this.options.nowIso();
    const outputJson = JSON.stringify({
      preview: update.outputPreview,
      ...(update.outputData ? { data: update.outputData } : {})
    });

    this.db
      .prepare(
        `
          UPDATE task_steps
          SET status = ?, output_json = ?, ended_at = ?
          WHERE id = ?
        `
      )
      .run(update.status, outputJson, now, stepId);

    const row = this.db
      .prepare(
        `
          SELECT
            id,
            task_id,
            task_run_id,
            step_index,
            kind,
            title,
            status,
            output_json,
            started_at,
            ended_at
          FROM task_steps
          WHERE id = ?
        `
      )
      .get(stepId) as TaskStepRow;

    return mapStep(row);
  }

  queueTask(taskId: string, triggerSource?: TriggerSource): TaskSummary {
    const now = this.options.nowIso();
    const values: Array<string | null> = [now];
    const triggerSourceClause = triggerSource ? ", trigger_source = ?" : "";
    if (triggerSource) {
      values.push(triggerSource);
    }
    values.push(taskId);

    return this.updateTask(
      taskId,
      `
        UPDATE tasks
        SET status = 'queued',
            error_summary = NULL,
            updated_at = ?
            ${triggerSourceClause}
        WHERE id = ?
      `,
      values
    );
  }

  markTaskRunning(taskId: string): TaskSummary {
    const now = this.options.nowIso();
    return this.updateTask(
      taskId,
      `
        UPDATE tasks
        SET status = 'running',
            started_at = COALESCE(started_at, ?),
            error_summary = NULL,
            updated_at = ?
        WHERE id = ?
      `,
      [now, now, taskId]
    );
  }

  markTaskAttention(input: {
    taskId: string;
    status: "waiting_user" | "blocked";
    reason: AttentionReason;
    message: string;
  }): TaskSummary {
    return this.updateTask(
      input.taskId,
      `
        UPDATE tasks
        SET status = ?,
            error_summary = ?,
            updated_at = ?
        WHERE id = ?
      `,
      [input.status, input.message, this.options.nowIso(), input.taskId]
    );
  }

  markTaskSucceeded(taskId: string, summaryText: string): TaskSummary {
    const now = this.options.nowIso();
    return this.updateTask(
      taskId,
      `
        UPDATE tasks
        SET status = 'succeeded',
            output_summary = ?,
            error_summary = NULL,
            completed_at = ?,
            updated_at = ?
        WHERE id = ?
      `,
      [summaryText, now, now, taskId]
    );
  }

  markTaskFailed(taskId: string, errorText: string): TaskSummary {
    return this.updateTask(
      taskId,
      `
        UPDATE tasks
        SET status = 'failed',
            error_summary = ?,
            updated_at = ?
        WHERE id = ?
      `,
      [errorText, this.options.nowIso(), taskId]
    );
  }

  createToolInvocation(input: {
    taskId: string;
    taskRunId: string;
    stepId: string;
    plan: ToolCallPlan;
  }): ToolInvocationSnapshot {
    const now = this.options.nowIso();
    const invocationId = this.options.createId("toolinv");
    const toolUseId = this.options.createId("toolu");
    const tool = getToolByName(input.plan.toolName);

    this.db
      .prepare(
        `
          INSERT INTO tool_invocations (
            id,
            tool_use_id,
            task_run_id,
            task_id,
            step_id,
            tool_name,
            status,
            is_read_only,
            is_destructive,
            is_concurrency_safe,
            input_json,
            started_at,
            created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)
        `
      )
      .run(
        invocationId,
        toolUseId,
        input.taskRunId,
        input.taskId,
        input.stepId,
        input.plan.toolName,
        tool.isReadOnly ? 1 : 0,
        tool.isDestructive ? 1 : 0,
        tool.isConcurrencySafe ? 1 : 0,
        input.plan.inputJson,
        now,
        now
      );

    return this.getToolInvocation(invocationId);
  }

  completeToolInvocationSuccess(input: {
    invocationId: string;
    toolUseId: string;
    taskId: string;
    taskRunId: string;
    workspaceId: string;
    plan: ToolCallPlan;
    result: ToolExecutionOutput;
    durationMs: number;
  }): { invocation: ToolInvocationSnapshot; artifact: ArtifactSnapshot | null } {
    const isLarge = shouldPersistToolResult(input.plan.toolName, input.result.rawOutputText);
    const now = this.options.nowIso();
    let artifact: ArtifactSnapshot | null = null;
    let outputArtifactId: string | null = null;
    let outputJson: string;
    const originalSizeBytes = Buffer.byteLength(input.result.rawOutputText, "utf8");
    const previewSizeBytes = Buffer.byteLength(input.result.preview, "utf8");

    if (isLarge) {
      const persisted = this.options.artifactStore.persistToolResultFile({
        toolUseId: input.toolUseId,
        outputText: input.result.rawOutputText,
        mimeType: input.result.mimeType
      });

      artifact = this.options.artifactStore.createArtifact({
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        taskRunId: input.taskRunId,
        kind: input.result.artifactKind ?? "tool_result",
        title: `${input.plan.toolName} result`,
        storageUri: persisted.storageUri,
        mimeType: input.result.mimeType,
        sizeBytes: persisted.sizeBytes,
        metadataJson: JSON.stringify({
          toolName: input.plan.toolName,
          originalSizeBytes: persisted.sizeBytes
        })
      });

      outputArtifactId = artifact.id;
      outputJson = JSON.stringify({
        persisted: true,
        artifact_id: artifact.id,
        storage_uri: persisted.storageUri,
        content_type: "application/json",
        tool_result_content_type: input.result.mimeType,
        original_size_bytes: persisted.sizeBytes,
        preview_size_bytes: previewSizeBytes,
        truncated: true,
        preview: input.result.preview,
        raw_output_text: null,
        llm_content: input.result.buildPersistedLlmContent
          ? input.result.buildPersistedLlmContent({
              artifactId: artifact.id,
              storageUri: persisted.storageUri,
              sizeBytes: persisted.sizeBytes,
              preview: input.result.preview,
              previewSizeBytes
            })
          : input.result.llmContent
      });
    } else {
      outputJson = JSON.stringify({
        persisted: false,
        content_type: "application/json",
        tool_result_content_type: input.result.mimeType,
        original_size_bytes: originalSizeBytes,
        preview_size_bytes: previewSizeBytes,
        truncated: false,
        preview: input.result.preview,
        raw_output_text: input.result.rawOutputText,
        llm_content: input.result.llmContent
      });
    }

    this.db
      .prepare(
        `
          UPDATE tool_invocations
          SET status = 'succeeded',
              output_json = ?,
              output_artifact_id = ?,
              duration_ms = ?,
              ended_at = ?
          WHERE id = ?
        `
      )
      .run(outputJson, outputArtifactId, input.durationMs, now, input.invocationId);

    return {
      invocation: this.getToolInvocation(input.invocationId),
      artifact
    };
  }

  completeToolInvocationFailure(input: {
    invocationId: string;
    errorText: string;
    durationMs: number;
  }): ToolInvocationSnapshot {
    const now = this.options.nowIso();
    this.db
      .prepare(
        `
          UPDATE tool_invocations
          SET status = 'failed',
              error_text = ?,
              duration_ms = ?,
              ended_at = ?
          WHERE id = ?
        `
      )
      .run(input.errorText, input.durationMs, now, input.invocationId);

    return this.getToolInvocation(input.invocationId);
  }

  private updateTask(
    taskId: string,
    updateSql: string,
    values: Array<string | number | null>
  ): TaskSummary {
    this.db.prepare(updateSql).run(...values);
    return mapTask(this.getTaskRow(taskId));
  }

  private getTaskRow(taskId: string): TaskRow {
    return this.db
      .prepare(
        `
          SELECT
            t.id,
            t.workspace_id,
            t.conversation_id,
            t.title,
            t.goal,
            t.status,
            t.execution_mode,
            t.trigger_source,
            t.assignee_agent,
            latest_run.harness_phase,
            latest_run.attention_reason,
            latest_run.id AS latest_run_id,
            t.output_summary,
            t.error_summary,
            t.updated_at
          FROM tasks t
          LEFT JOIN task_runs latest_run
            ON latest_run.id = (
              SELECT tr.id
              FROM task_runs tr
              WHERE tr.task_id = t.id
              ORDER BY tr.attempt_no DESC
              LIMIT 1
            )
          WHERE t.id = ?
        `
      )
      .get(taskId) as TaskRow;
  }

  private getRun(runId: string): TaskRunSnapshot {
    const row = this.db
      .prepare(
        `
          SELECT
            id,
            task_id,
            attempt_no,
            status,
            harness_phase,
            attention_reason,
            retry_count,
            checkpoint_uri,
            trigger_payload_json,
            last_heartbeat_at,
            started_at,
            ended_at
          FROM task_runs
          WHERE id = ?
        `
      )
      .get(runId) as TaskRunRow;

    return mapRun(row);
  }

  private getToolInvocation(invocationId: string): ToolInvocationSnapshot {
    const row = this.db
      .prepare(
        `
          SELECT
            id,
            tool_use_id,
            task_id,
            task_run_id,
            step_id,
            tool_name,
            status,
            input_json,
            output_json,
            output_artifact_id,
            error_text,
            duration_ms,
            started_at,
            ended_at
          FROM tool_invocations
          WHERE id = ?
        `
      )
      .get(invocationId) as ToolInvocationRow;

    return mapToolInvocation(row);
  }
}
