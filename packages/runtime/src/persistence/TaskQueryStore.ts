import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AttentionReason,
  ArtifactSnapshot,
  ConversationMessageSnapshot,
  ConversationSnapshot,
  HarnessPhase,
  OpenWorkspaceResult,
  TaskDetailInput,
  TaskDetailSnapshot,
  TaskListInput,
  TaskRunStatus,
  TaskSummary,
  WorkspaceSnapshot
} from "@paopao/shared";
import type { TaskExecutionRecord } from "../harness/types.ts";
import {
  mapArtifact,
  mapConversation,
  mapMessage,
  mapRun,
  mapStep,
  mapTask,
  mapToolInvocation,
  mapWorkspace,
  type ArtifactListRow,
  type ConversationRow,
  type MessageRow,
  type TaskExecutionRecordRow,
  type TaskRow,
  type TaskRunRow,
  type TaskStepRow,
  type ToolInvocationRow,
  type WorkspaceRow
} from "./sqliteMappers.ts";

type TaskQueryStoreOptions = {
  db: DatabaseSync;
  createId: (prefix: string) => string;
  nowIso: () => string;
};

export class TaskQueryStore {
  constructor(private readonly options: TaskQueryStoreOptions) {}

  private get db(): DatabaseSync {
    return this.options.db;
  }

  upsertWorkspace(rootPath: string): WorkspaceSnapshot {
    const now = this.options.nowIso();
    const existing = this.db
      .prepare(
        `
          SELECT id, name, root_path, last_opened_at
          FROM workspaces
          WHERE root_path = ?
        `
      )
      .get(rootPath) as WorkspaceRow | undefined;

    if (existing) {
      this.db
        .prepare(
          `
            UPDATE workspaces
            SET name = ?, last_opened_at = ?, updated_at = ?
            WHERE id = ?
          `
        )
        .run(path.basename(rootPath), now, now, existing.id);

      return {
        id: existing.id,
        name: path.basename(rootPath),
        rootPath,
        lastOpenedAt: now
      };
    }

    const workspaceId = this.options.createId("ws");
    this.db
      .prepare(
        `
          INSERT INTO workspaces (
            id,
            name,
            root_path,
            workspace_type,
            last_opened_at,
            created_at,
            updated_at
          )
          VALUES (?, ?, ?, 'local', ?, ?, ?)
        `
      )
      .run(workspaceId, path.basename(rootPath), rootPath, now, now, now);

    return {
      id: workspaceId,
      name: path.basename(rootPath),
      rootPath,
      lastOpenedAt: now
    };
  }

  getOrCreateConversation(workspaceId: string): ConversationSnapshot {
    const row = this.db
      .prepare(
        `
          SELECT
            id,
            workspace_id,
            title,
            started_at,
            last_message_at
          FROM conversations
          WHERE workspace_id = ?
          ORDER BY updated_at DESC
          LIMIT 1
        `
      )
      .get(workspaceId) as ConversationRow | undefined;

    if (row) {
      return mapConversation(row);
    }

    const now = this.options.nowIso();
    const conversationId = this.options.createId("conv");

    this.db
      .prepare(
        `
          INSERT INTO conversations (
            id,
            workspace_id,
            title,
            started_at,
            last_message_at,
            created_at,
            updated_at
          )
          VALUES (?, ?, ?, ?, NULL, ?, ?)
        `
      )
      .run(conversationId, workspaceId, "New conversation", now, now, now);

    return {
      id: conversationId,
      workspaceId,
      title: "New conversation",
      startedAt: now,
      lastMessageAt: null
    };
  }

  getConversationMessages(conversationId: string): ConversationMessageSnapshot[] {
    const rows = this.db
      .prepare(
        `
          SELECT
            id,
            conversation_id,
            task_id,
            sequence_no,
            role,
            message_type,
            content_text,
            content_json,
            created_at
          FROM conversation_messages
          WHERE conversation_id = ?
          ORDER BY sequence_no ASC
        `
      )
      .all(conversationId) as MessageRow[];

    return rows.map(mapMessage);
  }

  getTaskTranscriptMessages(input: {
    conversationId: string;
    taskId: string;
  }): ConversationMessageSnapshot[] {
    const rows = this.db
      .prepare(
        `
          SELECT
            id,
            conversation_id,
            task_id,
            sequence_no,
            role,
            message_type,
            content_text,
            content_json,
            created_at
          FROM conversation_messages
          WHERE conversation_id = ?
            AND task_id = ?
          ORDER BY sequence_no ASC
        `
      )
      .all(input.conversationId, input.taskId) as MessageRow[];

    return rows.map(mapMessage);
  }

  listTasks(input: TaskListInput): TaskSummary[] {
    const rows = this.db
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
          WHERE t.workspace_id = ?
          ORDER BY t.updated_at DESC, t.created_at DESC
        `
      )
      .all(input.workspaceId) as TaskRow[];

    return rows.map(mapTask);
  }

  getTaskDetail(input: TaskDetailInput): TaskDetailSnapshot {
    const taskRow = this.getTaskRow(input.taskId);
    if (!taskRow) {
      throw new Error(`Task not found: ${input.taskId}`);
    }

    const runs = this.db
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
          WHERE task_id = ?
          ORDER BY attempt_no DESC
        `
      )
      .all(input.taskId) as TaskRunRow[];

    const steps = this.db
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
          WHERE task_id = ?
          ORDER BY created_at ASC, step_index ASC
        `
      )
      .all(input.taskId) as TaskStepRow[];

    const tools = this.db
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
          WHERE task_id = ?
          ORDER BY started_at DESC
        `
      )
      .all(input.taskId) as ToolInvocationRow[];

    const artifacts = this.db
      .prepare(
        `
          SELECT
            id,
            task_id,
            task_run_id,
            kind,
            title,
            mime_type,
            size_bytes,
            created_at
          FROM artifacts
          WHERE task_id = ?
          ORDER BY created_at DESC
        `
      )
      .all(input.taskId) as ArtifactListRow[];

    return {
      task: mapTask(taskRow),
      runs: runs.map(mapRun),
      steps: steps.map(mapStep),
      tools: tools.map(mapToolInvocation),
      artifacts: artifacts.map(mapArtifact)
    };
  }

  openWorkspace(rootPath: string): OpenWorkspaceResult {
    const workspace = this.upsertWorkspace(rootPath);
    const conversation = this.getOrCreateConversation(workspace.id);
    const messages = this.getConversationMessages(conversation.id);
    const tasks = this.listTasks({ workspaceId: workspace.id });

    return {
      workspace,
      conversation,
      messages,
      tasks
    };
  }

  getWorkspaceRoot(workspaceId: string): string {
    const row = this.db
      .prepare(
        `
          SELECT root_path
          FROM workspaces
          WHERE id = ?
        `
      )
      .get(workspaceId) as { root_path: string } | undefined;

    if (!row) {
      throw new Error(`Workspace not found: ${workspaceId}`);
    }

    return row.root_path;
  }

  getTaskExecutionRecord(taskId: string): TaskExecutionRecord {
    const row = this.db
      .prepare(
        `
          SELECT
            t.id AS task_id,
            t.workspace_id,
            t.conversation_id,
            t.goal,
            t.status,
            latest_run.id AS latest_run_id,
            latest_run.status AS latest_run_status,
            latest_run.harness_phase AS latest_run_phase,
            latest_run.attention_reason AS latest_run_attention_reason,
            latest_run.checkpoint_uri AS latest_run_checkpoint_uri,
            COALESCE(latest_run.retry_count, 0) AS latest_run_retry_count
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
      .get(taskId) as TaskExecutionRecordRow | undefined;

    if (!row) {
      throw new Error(`Task not found: ${taskId}`);
    }

    return {
      taskId: row.task_id,
      workspaceId: row.workspace_id,
      conversationId: row.conversation_id,
      goal: row.goal,
      status: row.status,
      latestRunId: row.latest_run_id,
      latestRunStatus: row.latest_run_status,
      latestRunPhase: row.latest_run_phase,
      latestRunAttentionReason: row.latest_run_attention_reason,
      latestRunCheckpointUri: row.latest_run_checkpoint_uri,
      latestRunRetryCount: row.latest_run_retry_count
    };
  }

  getNextStepIndex(taskRunId: string): number {
    const row = this.db
      .prepare(
        `
          SELECT COALESCE(MAX(step_index), 0) + 1 AS next_step_index
          FROM task_steps
          WHERE task_run_id = ?
        `
      )
      .get(taskRunId) as { next_step_index: number };

    return row.next_step_index;
  }

  private getTaskRow(taskId: string): TaskRow | undefined {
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
      .get(taskId) as TaskRow | undefined;
  }
}
