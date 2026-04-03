import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { config as loadDotenv } from "dotenv";
import type {
  ChatSendMessageInput,
  ChatSendMessageResult,
  OpenWorkspaceResult,
  RuntimeEvent,
  TaskCommandResult,
  TaskDetailInput,
  TaskRetryInput,
  TaskResumeInput,
  TaskListInput,
  TaskSummary
} from "@paopao/shared";
import { ModelGateway, type ModelGatewayOptions } from "./model/gateway.ts";
import { CommitPipeline } from "./harness/CommitPipeline.ts";
import { HarnessRunner } from "./harness/HarnessRunner.ts";
import { RecoveryManager } from "./harness/RecoveryManager.ts";
import type { HarnessPersistenceAdapter } from "./harness/types.ts";
import { createAppLogger } from "./logging/logger.ts";
import { ArtifactStore } from "./persistence/ArtifactStore.ts";
import { CheckpointStore } from "./persistence/CheckpointStore.ts";
import { TaskCommandStore } from "./persistence/TaskCommandStore.ts";
import { TaskQueryStore } from "./persistence/TaskQueryStore.ts";
import type { Logger } from "pino";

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

export class PaopaoRuntime {
  private readonly db: DatabaseSync;

  private readonly events = new EventEmitter();

  private readonly dataRoot: string;

  private readonly modelGateway: ModelGateway;

  private readonly logger: Logger;

  private readonly commitPipeline: CommitPipeline;

  private readonly recoveryManager: RecoveryManager;

  private readonly harnessRunner: HarnessRunner;

  private readonly taskQueryStore: TaskQueryStore;

  private readonly taskCommandStore: TaskCommandStore;

  private readonly artifactStore: ArtifactStore;

  private readonly checkpointStore: CheckpointStore;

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

    this.artifactStore = new ArtifactStore({
      db: this.db,
      dataRoot: this.dataRoot,
      createId,
      nowIso
    });
    this.checkpointStore = new CheckpointStore({
      dataRoot: this.dataRoot
    });
    this.taskQueryStore = new TaskQueryStore({
      db: this.db,
      createId,
      nowIso
    });
    this.taskCommandStore = new TaskCommandStore({
      db: this.db,
      createId,
      nowIso,
      artifactStore: this.artifactStore
    });

    const persistenceAdapter: HarnessPersistenceAdapter = {
      getWorkspaceRoot: (workspaceId) => this.taskQueryStore.getWorkspaceRoot(workspaceId),
      getTaskExecutionRecord: (taskId) => this.taskQueryStore.getTaskExecutionRecord(taskId),
      getTaskTranscriptMessages: (input) => this.taskQueryStore.getTaskTranscriptMessages(input),
      getNextStepIndex: (taskRunId) => this.taskQueryStore.getNextStepIndex(taskRunId),
      queueTask: (taskId, triggerSource) => this.taskCommandStore.queueTask(taskId, triggerSource),
      markTaskRunning: (taskId) => this.taskCommandStore.markTaskRunning(taskId),
      markTaskAttention: (input) => this.taskCommandStore.markTaskAttention(input),
      markTaskSucceeded: (taskId, summaryText) =>
        this.taskCommandStore.markTaskSucceeded(taskId, summaryText),
      markTaskFailed: (taskId, errorText) => this.taskCommandStore.markTaskFailed(taskId, errorText),
      createRun: (input) => this.taskCommandStore.createRun(input),
      resumeRun: (input) => this.taskCommandStore.resumeRun(input),
      updateRun: (input) => this.taskCommandStore.updateRun(input),
      createStep: (input) => this.taskCommandStore.createStep(input),
      updateStep: (stepId, update) => this.taskCommandStore.updateStep(stepId, update),
      createToolInvocation: (input) => this.taskCommandStore.createToolInvocation(input),
      completeToolInvocationSuccess: (input) =>
        this.taskCommandStore.completeToolInvocationSuccess(input),
      completeToolInvocationFailure: (input) =>
        this.taskCommandStore.completeToolInvocationFailure(input),
      insertConversationMessage: (input) => this.taskCommandStore.insertConversationMessage(input),
      emitEvent: (event) => this.emitEvent(event),
      writeCheckpoint: (runId, checkpoint) => this.checkpointStore.writeCheckpoint(runId, checkpoint),
      readCheckpoint: (checkpointUri) => this.checkpointStore.readCheckpoint(checkpointUri)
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
    const result = this.taskQueryStore.openWorkspace(normalizedPath);
    const { workspace, conversation, messages, tasks } = result;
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

    return result;
  }

  listTasks(input: TaskListInput): TaskSummary[] {
    return this.taskQueryStore.listTasks(input);
  }

  getTaskDetail(input: TaskDetailInput) {
    return this.taskQueryStore.getTaskDetail(input);
  }

  async sendMessage(input: ChatSendMessageInput): Promise<ChatSendMessageResult> {
    const content = input.content.trim();

    if (!content) {
      throw new Error("Message content is required.");
    }

    const queuedTask = this.taskCommandStore.createTask({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      goal: content,
      title: displayTitle(content)
    });

    const userMessage = this.taskCommandStore.insertConversationMessage({
      conversationId: input.conversationId,
      taskId: queuedTask.id,
      role: "user",
      messageType: "text",
      contentText: content
    });
    this.logger.info(
      {
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        taskId: queuedTask.id,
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
}

export function createPaopaoRuntime(options?: RuntimeOptions): PaopaoRuntime {
  return new PaopaoRuntime(options);
}
