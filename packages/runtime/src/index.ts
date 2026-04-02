import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { config as loadDotenv } from "dotenv";
import type {
  AttentionReason,
  ArtifactSnapshot,
  ChatSendMessageInput,
  ChatSendMessageResult,
  ConversationMessageSnapshot,
  ConversationSnapshot,
  HarnessPhase,
  OpenWorkspaceResult,
  RuntimeEvent,
  TaskCommandResult,
  TaskDetailInput,
  TaskDetailSnapshot,
  TaskRetryInput,
  TaskRunSnapshot,
  TaskRunStatus,
  TaskResumeInput,
  TaskStepSnapshot,
  TaskListInput,
  TaskSummary,
  ToolInvocationSnapshot,
  TriggerSource,
  WorkspaceSnapshot
} from "@paopao/shared";
import {
  getToolByName,
  getToolInputSummary,
  shouldPersistToolResult,
  type ToolCallPlan
} from "./tooling/registry.ts";
import type { ToolExecutionOutput } from "./tooling/types.ts";
import { ModelGateway, type ModelGatewayOptions } from "./model/gateway.ts";
import { CommitPipeline } from "./harness/CommitPipeline.ts";
import { HarnessRunner } from "./harness/HarnessRunner.ts";
import { RecoveryManager } from "./harness/RecoveryManager.ts";
import type { HarnessCheckpoint, HarnessPersistenceAdapter, TaskExecutionRecord } from "./harness/types.ts";
import { createAppLogger } from "./logging/logger.ts";
import type { Logger } from "pino";

type ConversationRow = {
  id: string;
  workspace_id: string;
  title: string | null;
  started_at: string;
  last_message_at: string | null;
};

type MessageRow = {
  id: string;
  conversation_id: string;
  task_id: string | null;
  sequence_no: number;
  role: "user" | "assistant" | "system" | "tool";
  message_type: "text" | "event" | "tool_use" | "tool_result" | "summary";
  content_text: string | null;
  created_at: string;
};

type TaskRow = {
  id: string;
  workspace_id: string;
  conversation_id: string | null;
  title: string;
  goal: string;
  status: TaskSummary["status"];
  execution_mode: TaskSummary["executionMode"];
  trigger_source: TaskSummary["triggerSource"];
  assignee_agent: string;
  harness_phase: TaskSummary["harnessPhase"];
  attention_reason: TaskSummary["attentionReason"];
  latest_run_id: string | null;
  output_summary: string | null;
  error_summary: string | null;
  updated_at: string;
};

type TaskRunRow = {
  id: string;
  task_id: string;
  attempt_no: number;
  status: TaskRunSnapshot["status"];
  harness_phase: TaskRunSnapshot["harnessPhase"];
  attention_reason: TaskRunSnapshot["attentionReason"];
  retry_count: number;
  checkpoint_uri: string | null;
  trigger_payload_json: string | null;
  last_heartbeat_at: string | null;
  started_at: string;
  ended_at: string | null;
};

type TaskStepRow = {
  id: string;
  task_id: string;
  task_run_id: string;
  step_index: number;
  kind: TaskStepSnapshot["kind"];
  title: string;
  status: TaskStepSnapshot["status"];
  output_json: string | null;
  started_at: string | null;
  ended_at: string | null;
};

type WorkspaceRow = {
  id: string;
  name: string;
  root_path: string;
  last_opened_at: string | null;
};

type ToolInvocationRow = {
  id: string;
  tool_use_id: string;
  task_id: string;
  task_run_id: string;
  step_id: string | null;
  tool_name: ToolInvocationSnapshot["toolName"];
  status: ToolInvocationSnapshot["status"];
  input_json: string;
  output_json: string | null;
  output_artifact_id: string | null;
  error_text: string | null;
  duration_ms: number | null;
  started_at: string;
  ended_at: string | null;
};

type RuntimeOptions = {
  repoRoot?: string;
  dataRoot?: string;
  llm?: ModelGatewayOptions["llm"];
};

const APP_DIR_NAME = ".paopao";
const SCHEMA_FILE = path.join("db", "sqlite-schema-v0.1.sql");

function nowIso(): string {
  return new Date().toISOString();
}

function createId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function displayTitle(input: string): string {
  const trimmed = input.replace(/\s+/g, " ").trim();
  if (trimmed.length <= 48) {
    return trimmed;
  }
  return `${trimmed.slice(0, 45)}...`;
}

function findUp(startDir: string, relativeTarget: string): string | null {
  let currentDir = startDir;

  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(currentDir, relativeTarget);
    if (fs.existsSync(candidate)) {
      return candidate;
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }

  return null;
}

function resolveSchemaPath(repoRoot?: string): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    repoRoot ? path.join(repoRoot, SCHEMA_FILE) : null,
    findUp(process.cwd(), SCHEMA_FILE),
    findUp(moduleDir, SCHEMA_FILE)
  ].filter(Boolean) as string[];

  const schemaPath = candidates.find((candidate) => fs.existsSync(candidate));

  if (!schemaPath) {
    throw new Error("Unable to locate db/sqlite-schema-v0.1.sql");
  }

  return schemaPath;
}

function loadRuntimeEnv(repoRoot?: string): void {
  const envPath = path.join(repoRoot ?? process.cwd(), ".env");
  if (!fs.existsSync(envPath)) {
    return;
  }

  loadDotenv({
    path: envPath,
    override: false
  });
}

function parseOutputPreview(outputJson: string | null): string | null {
  if (!outputJson) {
    return null;
  }

  try {
    const parsed = JSON.parse(outputJson) as { preview?: string; summary?: string };
    return parsed.preview ?? parsed.summary ?? null;
  } catch {
    return null;
  }
}

function mapWorkspace(row: WorkspaceRow): WorkspaceSnapshot {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.root_path,
    lastOpenedAt: row.last_opened_at
  };
}

function mapConversation(row: ConversationRow): ConversationSnapshot {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title ?? "New conversation",
    startedAt: row.started_at,
    lastMessageAt: row.last_message_at
  };
}

function mapMessage(row: MessageRow): ConversationMessageSnapshot {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    sequenceNo: row.sequence_no,
    role: row.role,
    messageType: row.message_type,
    contentText: row.content_text ?? "",
    createdAt: row.created_at
  };
}

function mapTask(row: TaskRow): TaskSummary {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    conversationId: row.conversation_id,
    title: row.title,
    goal: row.goal,
    status: row.status,
    executionMode: row.execution_mode,
    triggerSource: row.trigger_source,
    assigneeAgent: row.assignee_agent,
    harnessPhase: row.harness_phase,
    attentionReason: row.attention_reason,
    latestRunId: row.latest_run_id,
    outputSummary: row.output_summary,
    errorSummary: row.error_summary,
    updatedAt: row.updated_at
  };
}

function mapRun(row: TaskRunRow): TaskRunSnapshot {
  let resumedFromCheckpoint = false;
  if (row.trigger_payload_json) {
    try {
      const parsed = JSON.parse(row.trigger_payload_json) as {
        resumedFromCheckpoint?: boolean;
      };
      resumedFromCheckpoint = parsed.resumedFromCheckpoint === true;
    } catch {
      resumedFromCheckpoint = false;
    }
  }

  return {
    id: row.id,
    taskId: row.task_id,
    attemptNo: row.attempt_no,
    status: row.status,
    harnessPhase: row.harness_phase,
    attentionReason: row.attention_reason,
    retryCount: row.retry_count,
    maxRetries: null,
    checkpointedAt: row.checkpoint_uri ? row.last_heartbeat_at : null,
    resumedFromCheckpoint,
    startedAt: row.started_at,
    endedAt: row.ended_at
  };
}

function mapStep(row: TaskStepRow): TaskStepSnapshot {
  return {
    id: row.id,
    taskId: row.task_id,
    taskRunId: row.task_run_id,
    stepIndex: row.step_index,
    kind: row.kind,
    title: row.title,
    status: row.status,
    outputPreview: parseOutputPreview(row.output_json),
    startedAt: row.started_at,
    endedAt: row.ended_at
  };
}

function mapToolInvocation(row: ToolInvocationRow): ToolInvocationSnapshot {
  const parsedInput = JSON.parse(row.input_json) as Record<string, unknown>;
  const parsedOutput = row.output_json ? (JSON.parse(row.output_json) as Record<string, unknown>) : null;

  return {
    id: row.id,
    toolUseId: row.tool_use_id,
    taskId: row.task_id,
    taskRunId: row.task_run_id,
    stepId: row.step_id,
    toolName: row.tool_name,
    status: row.status,
    inputSummary: getToolInputSummary(row.tool_name, parsedInput),
    outputPreview:
      parsedOutput && typeof parsedOutput.preview === "string"
        ? parsedOutput.preview
        : parsedOutput && typeof parsedOutput.raw_output_text === "string"
          ? parsedOutput.raw_output_text.slice(0, 512)
          : null,
    outputArtifactId: row.output_artifact_id,
    errorText: row.error_text,
    durationMs: row.duration_ms,
    startedAt: row.started_at,
    endedAt: row.ended_at
  };
}

export class PaopaoRuntime {
  private readonly db: DatabaseSync;

  private readonly events = new EventEmitter();

  private readonly dataRoot: string;

  private readonly modelGateway: ModelGateway;

  private readonly logger: Logger;

  private readonly commitPipeline: CommitPipeline;

  private readonly recoveryManager: RecoveryManager;

  private readonly harnessRunner: HarnessRunner;

  constructor(options: RuntimeOptions = {}) {
    loadRuntimeEnv(options.repoRoot);
    this.dataRoot = path.resolve(options.dataRoot ?? path.join(os.homedir(), APP_DIR_NAME));
    fs.mkdirSync(this.dataRoot, { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "tool-results"), { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "artifacts", "tasks"), { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "logs"), { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "tmp"), { recursive: true });

    this.logger = createAppLogger({
      dataRoot: this.dataRoot,
      name: "paopaobot-runtime"
    }).child({ scope: "runtime" });

    const dbPath = path.join(this.dataRoot, "app.db");
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");

    const schemaPath = resolveSchemaPath(options.repoRoot);
    const schemaSql = fs.readFileSync(schemaPath, "utf8");
    this.db.exec(schemaSql);

    this.modelGateway = new ModelGateway({
      llm: options.llm
    });

    const persistenceAdapter: HarnessPersistenceAdapter = {
      getWorkspaceRoot: (workspaceId) => this.getWorkspaceRoot(workspaceId),
      getTaskExecutionRecord: (taskId) => this.getTaskExecutionRecord(taskId),
      getNextStepIndex: (taskRunId) => this.getNextStepIndex(taskRunId),
      queueTask: (taskId, triggerSource) => this.queueTask(taskId, triggerSource),
      markTaskRunning: (taskId) => this.markTaskRunning(taskId),
      markTaskAttention: (input) => this.markTaskAttention(input),
      markTaskSucceeded: (taskId, summaryText) => this.markTaskSucceeded(taskId, summaryText),
      markTaskFailed: (taskId, errorText) => this.markTaskFailed(taskId, errorText),
      createRun: (input) => this.createRun(input),
      resumeRun: (input) => this.resumeRun(input),
      updateRun: (input) => this.updateRun(input),
      createStep: (input) => this.createStep(input),
      updateStep: (stepId, update) => this.updateStep(stepId, update),
      createToolInvocation: (input) => this.createToolInvocation(input),
      completeToolInvocationSuccess: (input) => this.completeToolInvocationSuccess(input),
      completeToolInvocationFailure: (input) => this.completeToolInvocationFailure(input),
      insertConversationMessage: (input) => this.insertConversationMessage(input),
      emitEvent: (event) => this.emitEvent(event),
      writeCheckpoint: (runId, checkpoint) => this.writeCheckpoint(runId, checkpoint),
      readCheckpoint: (checkpointUri) => this.readCheckpoint(checkpointUri)
    };

    this.commitPipeline = new CommitPipeline(
      persistenceAdapter,
      this.logger.child({ component: "commit-pipeline" })
    );
    this.recoveryManager = new RecoveryManager(
      persistenceAdapter,
      this.logger.child({ component: "recovery-manager" })
    );
    this.harnessRunner = new HarnessRunner(
      persistenceAdapter,
      this.modelGateway,
      this.commitPipeline,
      this.recoveryManager,
      this.logger.child({ component: "harness-runner" })
    );

    this.logger.info({ dataRoot: this.dataRoot, dbPath }, "Runtime initialized");
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.events.on("runtime-event", listener);
    return () => {
      this.events.off("runtime-event", listener);
    };
  }

  openWorkspace(rootPath: string): OpenWorkspaceResult {
    const normalizedPath = path.resolve(rootPath);
    const workspace = this.upsertWorkspace(normalizedPath);
    const conversation = this.getOrCreateConversation(workspace.id);
    const messages = this.getConversationMessages(conversation.id);
    const tasks = this.listTasks({ workspaceId: workspace.id });
    this.logger.info(
      {
        workspaceId: workspace.id,
        rootPath: normalizedPath,
        conversationId: conversation.id
      },
      "Workspace opened"
    );

    this.emitEvent({
      eventType: "workspace.updated",
      workspaceId: workspace.id,
      payload: {
        workspace,
        conversation
      }
    });

    return {
      workspace,
      conversation,
      messages,
      tasks
    };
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
    const taskRow = this.db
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
      .get(input.taskId) as TaskRow | undefined;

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
      .all(input.taskId) as Array<{
      id: string;
      task_id: string;
      task_run_id: string | null;
      kind: ArtifactSnapshot["kind"];
      title: string;
      mime_type: string | null;
      size_bytes: number | null;
      created_at: string;
    }>;

    return {
      task: mapTask(taskRow),
      runs: runs.map(mapRun),
      steps: steps.map(mapStep),
      tools: tools.map(mapToolInvocation),
      artifacts: artifacts.map((artifact) => ({
        id: artifact.id,
        taskId: artifact.task_id,
        taskRunId: artifact.task_run_id,
        kind: artifact.kind,
        title: artifact.title,
        mimeType: artifact.mime_type,
        sizeBytes: artifact.size_bytes,
        createdAt: artifact.created_at
      }))
    };
  }

  async sendMessage(input: ChatSendMessageInput): Promise<ChatSendMessageResult> {
    const content = input.content.trim();

    if (!content) {
      throw new Error("Message content is required.");
    }

    const userMessage = this.insertConversationMessage({
      conversationId: input.conversationId,
      taskId: null,
      role: "user",
      messageType: "text",
      contentText: content
    });
    this.logger.info(
      {
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        content
      },
      "Received chat message"
    );

    this.emitEvent({
      eventType: "conversation.message.created",
      workspaceId: input.workspaceId,
      payload: {
        message: userMessage
      }
    });

    const queuedTask = this.createTask({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      goal: content,
      title: displayTitle(content)
    });

    this.emitEvent({
      eventType: "task.created",
      workspaceId: input.workspaceId,
      payload: {
        task: queuedTask
      }
    });

    this.harnessRunner.startTask({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      taskId: queuedTask.id,
      prompt: content
    });

    return {
      message: userMessage,
      task: queuedTask
    };
  }

  resumeTask(input: TaskResumeInput): TaskCommandResult {
    this.logger.info({ taskId: input.taskId }, "IPC requested task resume");
    return this.harnessRunner.resumeTask(input);
  }

  retryTask(input: TaskRetryInput): TaskCommandResult {
    this.logger.info({ taskId: input.taskId }, "IPC requested task retry");
    return this.harnessRunner.retryTask(input.taskId);
  }

  private emitEvent(event: Omit<RuntimeEvent, "eventId" | "occurredAt">): void {
    const runtimeEvent = {
      ...event,
      eventId: createId("evt"),
      occurredAt: nowIso()
    } as RuntimeEvent;

    this.logger.debug(
      { eventType: runtimeEvent.eventType, workspaceId: runtimeEvent.workspaceId },
      "Runtime event emitted"
    );
    this.events.emit("runtime-event", runtimeEvent);
  }

  private upsertWorkspace(rootPath: string): WorkspaceSnapshot {
    const now = nowIso();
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

    const workspaceId = createId("ws");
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

  private getOrCreateConversation(workspaceId: string): ConversationSnapshot {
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

    const now = nowIso();
    const conversationId = createId("conv");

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

  private getConversationMessages(conversationId: string): ConversationMessageSnapshot[] {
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
            created_at
          FROM conversation_messages
          WHERE conversation_id = ?
          ORDER BY sequence_no ASC
        `
      )
      .all(conversationId) as MessageRow[];

    return rows.map(mapMessage);
  }

  private insertConversationMessage(input: {
    conversationId: string;
    taskId: string | null;
    role: MessageRow["role"];
    messageType: MessageRow["message_type"];
    contentText: string;
  }): ConversationMessageSnapshot {
    const now = nowIso();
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

    const messageId = createId("msg");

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
            created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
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
      createdAt: now
    };
  }

  private createTask(input: {
    workspaceId: string;
    conversationId: string;
    goal: string;
    title: string;
  }): TaskSummary {
    const now = nowIso();
    const taskId = createId("task");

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

    const row = this.db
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

    return mapTask(row);
  }

  private getWorkspaceRoot(workspaceId: string): string {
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

  private getTaskExecutionRecord(taskId: string): TaskExecutionRecord {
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
      .get(taskId) as
      | {
          task_id: string;
          workspace_id: string;
          conversation_id: string | null;
          goal: string;
          status: TaskSummary["status"];
          latest_run_id: string | null;
          latest_run_status: TaskRunStatus | null;
          latest_run_phase: HarnessPhase | null;
          latest_run_attention_reason: AttentionReason | null;
          latest_run_checkpoint_uri: string | null;
          latest_run_retry_count: number;
        }
      | undefined;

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

  private getNextStepIndex(taskRunId: string): number {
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

  private createRun(input: {
    taskId: string;
    retryCount?: number;
    phase?: HarnessPhase;
    triggerPayload?: Record<string, unknown>;
  }): TaskRunSnapshot {
    const now = nowIso();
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

    const runId = createId("run");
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

  private resumeRun(input: {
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

  private createStep(input: {
    taskId: string;
    taskRunId: string;
    stepIndex: number;
    kind: TaskStepSnapshot["kind"];
    title: string;
  }): TaskStepSnapshot {
    const now = nowIso();
    const stepId = createId("step");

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

  private updateStep(
    stepId: string,
    update: {
      status: TaskStepSnapshot["status"];
      outputPreview: string;
      outputData?: Record<string, unknown>;
    }
  ): TaskStepSnapshot {
    const now = nowIso();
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

  private updateTask(
    taskId: string,
    updateSql: string,
    values: Array<string | number | null>
  ): TaskSummary {
    this.db.prepare(updateSql).run(...values);
    const row = this.db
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

    return mapTask(row);
  }

  private updateRun(input: {
    runId: string;
    status?: TaskRunStatus;
    phase?: HarnessPhase | null;
    attentionReason?: AttentionReason | null;
    checkpointUri?: string | null;
    retryCount?: number;
    endedAt?: string | null;
    triggerPayload?: Record<string, unknown> | null;
  }): TaskRunSnapshot {
    const now = nowIso();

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
      .get(input.runId) as TaskRunRow;

    return mapRun(row);
  }

  private queueTask(taskId: string, triggerSource?: TriggerSource): TaskSummary {
    const now = nowIso();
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

  private markTaskRunning(taskId: string): TaskSummary {
    const now = nowIso();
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

  private markTaskAttention(input: {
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
      [input.status, input.message, nowIso(), input.taskId]
    );
  }

  private markTaskSucceeded(taskId: string, summaryText: string): TaskSummary {
    const now = nowIso();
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

  private markTaskFailed(taskId: string, errorText: string): TaskSummary {
    return this.updateTask(
      taskId,
      `
        UPDATE tasks
        SET status = 'failed',
            error_summary = ?,
            updated_at = ?
        WHERE id = ?
      `,
      [errorText, nowIso(), taskId]
    );
  }

  private createToolInvocation(input: {
    taskId: string;
    taskRunId: string;
    stepId: string;
    plan: ToolCallPlan;
  }): ToolInvocationSnapshot {
    const now = nowIso();
    const invocationId = createId("toolinv");
    const toolUseId = createId("toolu");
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

  private createArtifact(input: {
    workspaceId: string;
    taskId: string;
    taskRunId: string;
    kind: ArtifactSnapshot["kind"];
    title: string;
    storageUri: string;
    mimeType: string;
    sizeBytes: number;
    metadataJson: string;
  }): ArtifactSnapshot {
    const artifactId = createId("art");
    const now = nowIso();

    this.db
      .prepare(
        `
          INSERT INTO artifacts (
            id,
            workspace_id,
            task_id,
            task_run_id,
            kind,
            title,
            storage_uri,
            mime_type,
            size_bytes,
            metadata_json,
            created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .run(
        artifactId,
        input.workspaceId,
        input.taskId,
        input.taskRunId,
        input.kind,
        input.title,
        input.storageUri,
        input.mimeType,
        input.sizeBytes,
        input.metadataJson,
        now
      );

    return {
      id: artifactId,
      taskId: input.taskId,
      taskRunId: input.taskRunId,
      kind: input.kind,
      title: input.title,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      createdAt: now
    };
  }

  private persistToolResultFile(input: {
    toolUseId: string;
    outputText: string;
    mimeType: string;
  }): { storageUri: string; sizeBytes: number } {
    const extension = input.mimeType === "application/json" ? "json" : "txt";
    const tmpPath = path.join(this.dataRoot, "tmp", `${input.toolUseId}.${extension}.tmp`);
    const finalPath = path.join(this.dataRoot, "tool-results", `${input.toolUseId}.${extension}`);

    fs.writeFileSync(tmpPath, input.outputText, "utf8");
    fs.renameSync(tmpPath, finalPath);

    return {
      storageUri: finalPath,
      sizeBytes: Buffer.byteLength(input.outputText, "utf8")
    };
  }

  private writeCheckpoint(runId: string, checkpoint: HarnessCheckpoint): string {
    const checkpointDir = path.join(this.dataRoot, "checkpoints");
    fs.mkdirSync(checkpointDir, { recursive: true });

    const tmpPath = path.join(checkpointDir, `${runId}.json.tmp`);
    const finalPath = path.join(checkpointDir, `${runId}.json`);
    fs.writeFileSync(tmpPath, JSON.stringify(checkpoint, null, 2), "utf8");
    fs.renameSync(tmpPath, finalPath);

    return finalPath;
  }

  private readCheckpoint(checkpointUri: string): HarnessCheckpoint | null {
    if (!fs.existsSync(checkpointUri)) {
      return null;
    }

    const raw = fs.readFileSync(checkpointUri, "utf8");
    return JSON.parse(raw) as HarnessCheckpoint;
  }

  private completeToolInvocationSuccess(input: {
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
    const now = nowIso();
    let artifact: ArtifactSnapshot | null = null;
    let outputArtifactId: string | null = null;
    let outputJson: string;
    const originalSizeBytes = Buffer.byteLength(input.result.rawOutputText, "utf8");
    const previewSizeBytes = Buffer.byteLength(input.result.preview, "utf8");

    if (isLarge) {
      const persisted = this.persistToolResultFile({
        toolUseId: input.toolUseId,
        outputText: input.result.rawOutputText,
        mimeType: input.result.mimeType
      });

      artifact = this.createArtifact({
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
      .get(input.invocationId) as ToolInvocationRow;

    return {
      invocation: mapToolInvocation(row),
      artifact
    };
  }

  private completeToolInvocationFailure(input: {
    invocationId: string;
    errorText: string;
    durationMs: number;
  }): ToolInvocationSnapshot {
    const now = nowIso();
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
      .get(input.invocationId) as ToolInvocationRow;

    return mapToolInvocation(row);
  }

}

export function createPaopaoRuntime(options?: RuntimeOptions): PaopaoRuntime {
  return new PaopaoRuntime(options);
}
