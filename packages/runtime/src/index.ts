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
  WorkspaceSnapshot
} from "@paopao/shared";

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

type RuntimeOptions = {
  repoRoot?: string;
  dataRoot?: string;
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

export class PaopaoRuntime {
  private readonly db: DatabaseSync;

  private readonly events = new EventEmitter();

  constructor(options: RuntimeOptions = {}) {
    const dataRoot = options.dataRoot ?? path.join(os.homedir(), APP_DIR_NAME);
    fs.mkdirSync(dataRoot, { recursive: true });

    const dbPath = path.join(dataRoot, "app.db");
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");

    const schemaPath = resolveSchemaPath(options.repoRoot);
    const schemaSql = fs.readFileSync(schemaPath, "utf8");
    this.db.exec(schemaSql);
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
    }
  ): TaskStepSnapshot {
    const now = nowIso();
    const outputJson = JSON.stringify({ preview: update.outputPreview });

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

    const planStep = this.createStep({
      taskId: input.taskId,
      taskRunId: run.id,
      stepIndex: 1,
      kind: "plan",
      title: "Analyze goal and create execution plan"
    });

    this.emitEvent({
      eventType: "task.step.created",
      workspaceId: input.workspaceId,
      payload: {
        step: planStep
      }
    });

    await sleep(180);

    const completedPlanStep = this.updateStep(planStep.id, {
      status: "succeeded",
      outputPreview: "Parsed the chat request, created the main task, and prepared a minimal execution path."
    });

    this.emitEvent({
      eventType: "task.step.updated",
      workspaceId: input.workspaceId,
      payload: {
        step: completedPlanStep
      }
    });

    const toolStep = this.createStep({
      taskId: input.taskId,
      taskRunId: run.id,
      stepIndex: 2,
      kind: "tool",
      title: "Persist task state into SQLite"
    });

    this.emitEvent({
      eventType: "task.step.created",
      workspaceId: input.workspaceId,
      payload: {
        step: toolStep
      }
    });

    await sleep(180);

    const completedToolStep = this.updateStep(toolStep.id, {
      status: "succeeded",
      outputPreview: "Stored the workspace, conversation, task, run, and messages so the UI can recover from refresh."
    });

    this.emitEvent({
      eventType: "task.step.updated",
      workspaceId: input.workspaceId,
      payload: {
        step: completedToolStep
      }
    });

    const summaryStep = this.createStep({
      taskId: input.taskId,
      taskRunId: run.id,
      stepIndex: 3,
      kind: "summary",
      title: "Return a chat summary"
    });

    this.emitEvent({
      eventType: "task.step.created",
      workspaceId: input.workspaceId,
      payload: {
        step: summaryStep
      }
    });

    await sleep(220);

    const summaryText = `第一条纵向切片已经跑通：工作区已打开，用户消息已落库，主任务已创建并完成，当前链路的输入是“${input.prompt}”。下一步可以把这里的模拟执行替换成真实 Tool 调用和模型循环。`;

    const completedSummaryStep = this.updateStep(summaryStep.id, {
      status: "succeeded",
      outputPreview: summaryText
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
  }
}

export function createPaopaoRuntime(options?: RuntimeOptions): PaopaoRuntime {
  return new PaopaoRuntime(options);
}
