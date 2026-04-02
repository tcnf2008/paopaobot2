import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type {
  ArtifactSnapshot,
  ChatSendMessageInput,
  ChatSendMessageResult,
  ConversationMessageSnapshot,
  ConversationSnapshot,
  OpenWorkspaceResult,
  RuntimeEvent,
  TaskDetailInput,
  TaskDetailSnapshot,
  TaskRunSnapshot,
  TaskStepSnapshot,
  TaskSummary,
  TaskListInput,
  ToolInvocationSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import {
  executeToolPlan,
  getToolByName,
  getToolInputSummary,
  planToolPrompt,
  shouldPersistToolResult,
  type ToolCallPlan
} from "./tooling/registry.ts";
import {
  buildPlannerPromptPackage,
  summarizePlannerPromptPackage,
  type PlannerPromptPackage
} from "./planning/prompt.ts";
import { ModelGateway, type ModelGatewayOptions } from "./model/gateway.ts";
import type { PlannerTrace, SummaryTrace } from "./model/types.ts";
import { buildAssistantSummaryPromptPackage } from "./summary/prompt.ts";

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
  output_summary: string | null;
  error_summary: string | null;
  updated_at: string;
};

type TaskRunRow = {
  id: string;
  task_id: string;
  attempt_no: number;
  status: TaskRunSnapshot["status"];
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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
      `Preview:`,
      firstRun.toolPreview || "(no output)"
    ].join("\n");
  }

  const lastRun = input.toolRuns[input.toolRuns.length - 1];
  return [
    `Completed ${input.toolRuns.length} tool calls.`,
    `Last tool: ${lastRun.toolName}`,
    `Last input: ${lastRun.toolInputSummary}`,
    `Latest preview:`,
    lastRun.toolPreview || "(no output)"
  ].join("\n");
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
    outputSummary: row.output_summary,
    errorSummary: row.error_summary,
    updatedAt: row.updated_at
  };
}

function mapRun(row: TaskRunRow): TaskRunSnapshot {
  return {
    id: row.id,
    taskId: row.task_id,
    attemptNo: row.attempt_no,
    status: row.status,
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

  constructor(options: RuntimeOptions = {}) {
    this.dataRoot = path.resolve(options.dataRoot ?? path.join(os.homedir(), APP_DIR_NAME));
    fs.mkdirSync(this.dataRoot, { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "tool-results"), { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "artifacts", "tasks"), { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "tmp"), { recursive: true });

    const dbPath = path.join(this.dataRoot, "app.db");
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");

    const schemaPath = resolveSchemaPath(options.repoRoot);
    const schemaSql = fs.readFileSync(schemaPath, "utf8");
    this.db.exec(schemaSql);

    this.modelGateway = new ModelGateway({
      llm: options.llm
    });
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.events.on("runtime-event", listener);
    return () => {
      this.events.off("runtime-event", listener);
    };
  }

  getPlannerPromptPackage(input: { userPrompt: string }): PlannerPromptPackage {
    return buildPlannerPromptPackage({
      userPrompt: input.userPrompt,
      workspaceRoot: process.cwd(),
      iterationNo: 1,
      priorToolResults: []
    });
  }

  openWorkspace(rootPath: string): OpenWorkspaceResult {
    const normalizedPath = path.resolve(rootPath);
    const workspace = this.upsertWorkspace(normalizedPath);
    const conversation = this.getOrCreateConversation(workspace.id);
    const messages = this.getConversationMessages(conversation.id);
    const tasks = this.listTasks({ workspaceId: workspace.id });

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
            id,
            workspace_id,
            conversation_id,
            title,
            goal,
            status,
            execution_mode,
            trigger_source,
            assignee_agent,
            output_summary,
            error_summary,
            updated_at
          FROM tasks
          WHERE workspace_id = ?
          ORDER BY updated_at DESC, created_at DESC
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
            id,
            workspace_id,
            conversation_id,
            title,
            goal,
            status,
            execution_mode,
            trigger_source,
            assignee_agent,
            output_summary,
            error_summary,
            updated_at
          FROM tasks
          WHERE id = ?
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

    void this.runVerticalSlice({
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

  private emitEvent(event: Omit<RuntimeEvent, "eventId" | "occurredAt">): void {
    const runtimeEvent = {
      ...event,
      eventId: createId("evt"),
      occurredAt: nowIso()
    } as RuntimeEvent;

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
            id,
            workspace_id,
            conversation_id,
            title,
            goal,
            status,
            execution_mode,
            trigger_source,
            assignee_agent,
            output_summary,
            error_summary,
            updated_at
          FROM tasks
          WHERE id = ?
        `
      )
      .get(taskId) as TaskRow;

    return mapTask(row);
  }

  private createRun(taskId: string): TaskRunSnapshot {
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
        .get(taskId) as { next_attempt: number }).next_attempt;

    const runId = createId("run");
    this.db
      .prepare(
        `
          INSERT INTO task_runs (
            id,
            task_id,
            attempt_no,
            status,
            started_at,
            created_at
          )
          VALUES (?, ?, ?, 'running', ?, ?)
        `
      )
      .run(runId, taskId, attemptNo, now, now);

    return {
      id: runId,
      taskId,
      attemptNo,
      status: "running",
      startedAt: now,
      endedAt: null
    };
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
            id,
            workspace_id,
            conversation_id,
            title,
            goal,
            status,
            execution_mode,
            trigger_source,
            assignee_agent,
            output_summary,
            error_summary,
            updated_at
          FROM tasks
          WHERE id = ?
        `
      )
      .get(taskId) as TaskRow;

    return mapTask(row);
  }

  private updateRun(runId: string, status: TaskRunSnapshot["status"]): TaskRunSnapshot {
    const endedAt = nowIso();

    this.db
      .prepare(
        `
          UPDATE task_runs
          SET status = ?, ended_at = ?
          WHERE id = ?
        `
      )
      .run(status, endedAt, runId);

    const row = this.db
      .prepare(
        `
          SELECT
            id,
            task_id,
            attempt_no,
            status,
            started_at,
            ended_at
          FROM task_runs
          WHERE id = ?
        `
      )
      .get(runId) as TaskRunRow;

    return mapRun(row);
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

  private completeToolInvocationSuccess(input: {
    invocationId: string;
    toolUseId: string;
    taskId: string;
    taskRunId: string;
    workspaceId: string;
    plan: ToolCallPlan;
    result: Awaited<ReturnType<typeof executeToolPlan>>;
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

  private getWorkspaceIdForTask(taskId: string): string {
    const row = this.db
      .prepare(
        `
          SELECT workspace_id
          FROM tasks
          WHERE id = ?
        `
      )
      .get(taskId) as { workspace_id: string } | undefined;

    if (!row) {
      throw new Error(`Task not found: ${taskId}`);
    }

    return row.workspace_id;
  }

  private async runVerticalSlice(input: {
    workspaceId: string;
    conversationId: string;
    taskId: string;
    prompt: string;
  }): Promise<void> {
    const MAX_TOOL_ITERATIONS = 4;
    const workspaceRoot = this.db
      .prepare(
        `
          SELECT root_path
          FROM workspaces
          WHERE id = ?
        `
      )
      .get(input.workspaceId) as { root_path: string };

    const runningTask = this.updateTask(
      input.taskId,
      `
        UPDATE tasks
        SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE id = ?
      `,
      [nowIso(), nowIso(), input.taskId]
    );

    this.emitEvent({
      eventType: "task.updated",
      workspaceId: input.workspaceId,
      payload: {
        task: runningTask
      }
    });

    const run = this.createRun(input.taskId);
    this.emitEvent({
      eventType: "task.run.created",
      workspaceId: input.workspaceId,
      payload: {
        run
      }
    });

    let planStep: TaskStepSnapshot | null = null;
    let toolPlan: ToolCallPlan | null = null;
    let toolStep: TaskStepSnapshot | null = null;
    let invocation: ToolInvocationSnapshot | null = null;
    let toolStartedAt = 0;
    let plannerPromptPackage: PlannerPromptPackage | null = null;
    let plannerStatusLine = "Planner: local parser";
    let plannerTrace: PlannerTrace | null = null;
    let summaryTrace: SummaryTrace | null = null;
    let summaryStatusLine = "Summary: fallback template";
    let harnessFinalText: string | null = null;
    let nextStepIndex = 1;
    const completedToolRuns: Array<{
      toolCallId: string;
      toolName: string;
      toolInputJson: string;
      toolInputSummary: string;
      toolPreview: string;
      toolLlmContent: Record<string, unknown>;
      outputArtifactId: string | null;
    }> = [];

    try {
      for (let iteration = 1; iteration <= MAX_TOOL_ITERATIONS; iteration += 1) {
        planStep = this.createStep({
          taskId: input.taskId,
          taskRunId: run.id,
          stepIndex: nextStepIndex,
          kind: "plan",
          title:
            iteration === 1 ? "Parse the user request into a tool plan" : `Plan next tool action (${iteration})`
        });
        nextStepIndex += 1;

        this.emitEvent({
          eventType: "task.step.created",
          workspaceId: input.workspaceId,
          payload: {
            step: planStep
          }
        });

        toolPlan = null;
        toolStep = null;
        invocation = null;
        plannerTrace = null;
        plannerPromptPackage = buildPlannerPromptPackage({
          userPrompt: input.prompt,
          workspaceRoot: workspaceRoot.root_path,
          iterationNo: iteration,
          priorToolResults: completedToolRuns.map((toolRun) => ({
            toolCallId: toolRun.toolCallId,
            toolName: toolRun.toolName,
            toolInputJson: toolRun.toolInputJson,
            toolInputSummary: toolRun.toolInputSummary,
            toolPreview: toolRun.toolPreview,
            toolLlmContent: toolRun.toolLlmContent,
            outputArtifactId: toolRun.outputArtifactId
          }))
        });
        plannerStatusLine = "Planner: local parser";
        let plannedToolCallId: string | null = null;

        if (this.modelGateway.hasPlanner) {
          try {
            const plannerDecision = await this.modelGateway.planWithTools({
              promptPackage: plannerPromptPackage,
              workspaceRoot: workspaceRoot.root_path
            });

            if (plannerDecision) {
              plannerTrace = plannerDecision.trace;

              if (plannerDecision.plan) {
                toolPlan = plannerDecision.plan;
                plannedToolCallId = plannerDecision.toolCallId;
                plannerStatusLine = `Planner: ${plannerDecision.plannerLabel}`;
              } else if (plannerDecision.assistantText?.trim()) {
                harnessFinalText = plannerDecision.assistantText.trim();
                plannerStatusLine = `Planner: ${plannerDecision.plannerLabel} returned final text`;
              } else {
                plannerStatusLine = `Planner: ${plannerDecision.plannerLabel} returned no tool call`;
              }
            }
          } catch (error) {
            plannerStatusLine = `Planner: LLM unavailable, fell back to local parser (${error instanceof Error ? error.message : "unknown error"})`;
          }
        }

        if (!toolPlan && iteration === 1) {
          toolPlan = planToolPrompt(input.prompt, {
            workspaceRoot: workspaceRoot.root_path
          });
        }

        if (!toolPlan) {
          const completedPlanStep = this.updateStep(planStep.id, {
            status: "succeeded",
            outputPreview: [
              summarizePlannerPromptPackage(plannerPromptPackage),
              plannerStatusLine,
              harnessFinalText
                ? "Model returned final text. Stop the loop."
                : completedToolRuns.length > 0
                  ? "No further tool call selected. Move to final answer."
                  : "No tool call selected."
            ].join("\n"),
            outputData: {
              planner_status: plannerStatusLine,
              available_tools: plannerPromptPackage.availableToolNames,
              selected_tool_name: null,
              selected_input_json: null,
              planner_trace: plannerTrace,
              final_text: harnessFinalText
            }
          });

          this.emitEvent({
            eventType: "task.step.updated",
            workspaceId: input.workspaceId,
            payload: {
              step: completedPlanStep
            }
          });

          if (completedToolRuns.length === 0) {
            if (harnessFinalText) {
              break;
            }
            throw new Error(
              `Unsupported command. Available tools: ${plannerPromptPackage.availableToolNames.join(", ")}. Use one of: \`Read <path> [--offset N] [--limit N]\`, \`Grep <pattern> [--path subdir]\`, \`Bash <command>\`.`
            );
          }

          break;
        }

        const completedPlanStep = this.updateStep(planStep.id, {
          status: "succeeded",
          outputPreview: [
            summarizePlannerPromptPackage(plannerPromptPackage),
            plannerStatusLine,
            `Planned ${toolPlan.toolName}: ${toolPlan.inputSummary}`
          ].join("\n"),
          outputData: {
            planner_status: plannerStatusLine,
            available_tools: plannerPromptPackage.availableToolNames,
            selected_tool_name: toolPlan.toolName,
            selected_input_json: toolPlan.inputJson,
            planner_trace: plannerTrace
          }
        });

        this.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: {
            step: completedPlanStep
          }
        });

        toolStep = this.createStep({
          taskId: input.taskId,
          taskRunId: run.id,
          stepIndex: nextStepIndex,
          kind: "tool",
          title: toolPlan.stepTitle
        });
        nextStepIndex += 1;

        this.emitEvent({
          eventType: "task.step.created",
          workspaceId: input.workspaceId,
          payload: {
            step: toolStep
          }
        });

        invocation = this.createToolInvocation({
          taskId: input.taskId,
          taskRunId: run.id,
          stepId: toolStep.id,
          plan: toolPlan
        });

        toolStartedAt = Date.now();
        const toolResult = await executeToolPlan(toolPlan, {
          workspaceRoot: workspaceRoot.root_path
        });
        const durationMs = Date.now() - toolStartedAt;

        const completedInvocation = this.completeToolInvocationSuccess({
          invocationId: invocation.id,
          toolUseId: invocation.toolUseId,
          taskId: input.taskId,
          taskRunId: run.id,
          workspaceId: input.workspaceId,
          plan: toolPlan,
          result: toolResult,
          durationMs
        });

        if (completedInvocation.artifact) {
          this.emitEvent({
            eventType: "artifact.created",
            workspaceId: input.workspaceId,
            payload: {
              artifact: completedInvocation.artifact
            }
          });
        }

        const completedToolStep = this.updateStep(toolStep.id, {
          status: "succeeded",
          outputPreview: toolResult.preview
        });

        this.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: {
            step: completedToolStep
          }
        });

        completedToolRuns.push({
          toolCallId: plannedToolCallId ?? invocation.toolUseId,
          toolName: toolPlan.toolName,
          toolInputJson: toolPlan.inputJson,
          toolInputSummary: toolPlan.inputSummary,
          toolPreview: toolResult.preview,
          toolLlmContent: toolResult.llmContent,
          outputArtifactId: completedInvocation.invocation.outputArtifactId
        });

        if (!this.modelGateway.hasPlanner) {
          break;
        }
      }

      if (completedToolRuns.length === 0 && !harnessFinalText) {
        throw new Error("No tool call was executed.");
      }

      const summaryStep = this.createStep({
        taskId: input.taskId,
        taskRunId: run.id,
        stepIndex: nextStepIndex,
        kind: "summary",
        title: "Return execution summary"
      });

      this.emitEvent({
        eventType: "task.step.created",
        workspaceId: input.workspaceId,
        payload: {
          step: summaryStep
        }
      });

      let summaryText = harnessFinalText;

      if (summaryText) {
        summaryStatusLine = "Summary: harness final text";
      } else {
        summaryText = buildFallbackSummary({
          toolRuns: completedToolRuns.map((toolRun) => ({
            toolName: toolRun.toolName,
            toolInputSummary: toolRun.toolInputSummary,
            toolPreview: toolRun.toolPreview
          }))
        });

        try {
          const summaryPromptPackage = buildAssistantSummaryPromptPackage({
            userPrompt: input.prompt,
            toolRuns: completedToolRuns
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
        }
      }

      const completedSummaryStep = this.updateStep(summaryStep.id, {
        status: "succeeded",
        outputPreview: summaryText,
        outputData: {
          summary_status: summaryStatusLine,
          summary_trace: summaryTrace
        }
      });

      this.emitEvent({
        eventType: "task.step.updated",
        workspaceId: input.workspaceId,
        payload: {
          step: completedSummaryStep
        }
      });

      const completedRun = this.updateRun(run.id, "succeeded");
      this.emitEvent({
        eventType: "task.run.updated",
        workspaceId: input.workspaceId,
        payload: {
          run: completedRun
        }
      });

      const succeededTask = this.updateTask(
        input.taskId,
        `
          UPDATE tasks
          SET status = 'succeeded', output_summary = ?, completed_at = ?, updated_at = ?
          WHERE id = ?
        `,
        [summaryText, nowIso(), nowIso(), input.taskId]
      );

      this.emitEvent({
        eventType: "task.updated",
        workspaceId: input.workspaceId,
        payload: {
          task: succeededTask
        }
      });

      const assistantMessage = this.insertConversationMessage({
        conversationId: input.conversationId,
        taskId: input.taskId,
        role: "assistant",
        messageType: "summary",
        contentText: summaryText
      });

      this.emitEvent({
        eventType: "conversation.message.created",
        workspaceId: input.workspaceId,
        payload: {
          message: assistantMessage
        }
      });
    } catch (error) {
      const errorText = error instanceof Error ? error.message : "Tool execution failed.";

      if (toolPlan && toolStep && invocation) {
        const failedInvocation = this.completeToolInvocationFailure({
          invocationId: invocation.id,
          errorText,
          durationMs: toolStartedAt > 0 ? Date.now() - toolStartedAt : 0
        });

        const completedFailedToolStep = this.updateStep(toolStep.id, {
          status: "failed",
          outputPreview: errorText
        });

        this.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: {
            step: completedFailedToolStep
          }
        });

        if (failedInvocation.errorText) {
          this.emitEvent({
            eventType: "task.updated",
            workspaceId: input.workspaceId,
            payload: {
              task: this.updateTask(
                input.taskId,
                `
                  UPDATE tasks
                  SET error_summary = ?, updated_at = ?
                  WHERE id = ?
                `,
                [failedInvocation.errorText, nowIso(), input.taskId]
              )
            }
          });
        }
      } else if (planStep && plannerPromptPackage) {
        const failedPlanStep = this.updateStep(planStep.id, {
          status: "failed",
          outputPreview: errorText,
          outputData: {
            planner_status: plannerStatusLine,
            available_tools: plannerPromptPackage.availableToolNames,
            planner_trace: plannerTrace
          }
        });

        this.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: {
            step: failedPlanStep
          }
        });
      }

      const failedRun = this.updateRun(run.id, "failed");
      this.emitEvent({
        eventType: "task.run.updated",
        workspaceId: input.workspaceId,
        payload: {
          run: failedRun
        }
      });

      const failedTask = this.updateTask(
        input.taskId,
        `
          UPDATE tasks
          SET status = 'failed', error_summary = ?, updated_at = ?
          WHERE id = ?
        `,
        [errorText, nowIso(), input.taskId]
      );

      this.emitEvent({
        eventType: "task.updated",
        workspaceId: input.workspaceId,
        payload: {
          task: failedTask
        }
      });

      const assistantMessage = this.insertConversationMessage({
        conversationId: input.conversationId,
        taskId: input.taskId,
        role: "assistant",
        messageType: "summary",
        contentText: `Task failed.\n${errorText}`
      });

      this.emitEvent({
        eventType: "conversation.message.created",
        workspaceId: input.workspaceId,
        payload: {
          message: assistantMessage
        }
      });
    }
  }
}

export function createPaopaoRuntime(options?: RuntimeOptions): PaopaoRuntime {
  return new PaopaoRuntime(options);
}
