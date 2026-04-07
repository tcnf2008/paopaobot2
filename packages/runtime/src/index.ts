import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { config as loadDotenv } from "dotenv";
import type {
  ContinueSessionInput,
  ContinueSessionResult,
  CreateSessionInput,
  CreateSessionResult,
  OpenWorkspaceResult,
  RuntimeEvent,
  SelectSessionInput,
  SelectSessionResult,
  SendMessageInput,
  SendMessageResult,
  TaskSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import { createAppLogger, resolveProcessRuntimeInfo } from "./logging/logger.ts";
import { ModelGateway, type ModelGatewayOptions } from "./model/gateway.ts";
import { QueryLoop } from "./session/QueryLoop.ts";
import {
  readQueryLoopSettings,
  type QueryLoopSettingsOverrides
} from "./session/queryLoopConfig.ts";
import { ArtifactStore } from "./persistence/ArtifactStore.ts";
import { SessionStore } from "./persistence/SessionStore.ts";
import { TaskStore } from "./persistence/TaskStore.ts";
import { TranscriptStore } from "./persistence/TranscriptStore.ts";
import { StorageLayout } from "./persistence/storageLayout.ts";
import { SubagentStore } from "./persistence/SubagentStore.ts";
import { SessionMemoryStore } from "./persistence/SessionMemoryStore.ts";
import { MemoryStore } from "./persistence/MemoryStore.ts";
import { MemoryExtractionPipeline } from "./memory/MemoryExtractionPipeline.ts";
import { getAgentDefinition } from "./agents/AgentRegistry.ts";
import { buildSubagentContextMessage } from "./agents/SubagentContext.ts";
import { buildSubagentHandoff } from "./agents/SubagentHandoff.ts";
import type { Logger } from "pino";

type RuntimeOptions = {
  repoRoot?: string;
  dataRoot?: string;
  llm?: ModelGatewayOptions["llm"];
  queryLoop?: QueryLoopSettingsOverrides;
  modelGateway?: ModelGateway;
};

const APP_DIR_NAME = ".paopao";

function nowIso(): string {
  return new Date().toISOString();
}

function createId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function workspaceIdFromRoot(rootPath: string): string {
  return `ws_${createHash("sha1").update(rootPath).digest("hex").slice(0, 16)}`;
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
  private readonly events = new EventEmitter();

  private readonly dataRoot: string;

  private readonly logger: Logger;

  private readonly sessionStore: SessionStore;

  private readonly transcriptStore: TranscriptStore;

  private readonly taskStore: TaskStore;

  private readonly artifactStore: ArtifactStore;

  private readonly queryLoop: QueryLoop;

  private readonly subagentStore: SubagentStore;

  private readonly sessionMemoryStore: SessionMemoryStore;

  private readonly memoryStore: MemoryStore;

  private readonly memoryExtractionPipeline: MemoryExtractionPipeline;

  private readonly workspaceRoots = new Map<string, string>();

  private readonly runningSessions = new Set<string>();

  constructor(options: RuntimeOptions = {}) {
    loadRuntimeEnv(options.repoRoot);
    this.dataRoot = path.resolve(options.dataRoot ?? path.join(os.homedir(), APP_DIR_NAME));
    fs.mkdirSync(this.dataRoot, { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "logs"), { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "workspaces"), { recursive: true });

    this.logger = createAppLogger({
      dataRoot: this.dataRoot,
      name: "paopaobot-runtime"
    }).child({ scope: "runtime" });

    const modelGateway = options.modelGateway ?? new ModelGateway({ llm: options.llm });
    const queryLoopSettings = readQueryLoopSettings(options.queryLoop);
    const storageLayout = new StorageLayout({
      dataRoot: this.dataRoot,
      workspaceIdFromRoot
    });
    this.transcriptStore = new TranscriptStore({
      createId,
      nowIso,
      storageLayout
    });
    this.sessionStore = new SessionStore({
      createId,
      nowIso,
      storageLayout,
      transcriptStore: this.transcriptStore,
      workspaceIdFromRoot
    });
    this.taskStore = new TaskStore({
      createId,
      nowIso,
      storageLayout
    });
    this.artifactStore = new ArtifactStore({
      createId,
      storageLayout
    });
    this.subagentStore = new SubagentStore({
      storageLayout
    });
    this.sessionMemoryStore = new SessionMemoryStore({
      nowIso,
      storageLayout
    });
    this.memoryStore = new MemoryStore({
      nowIso,
      storageLayout
    });
    this.memoryExtractionPipeline = new MemoryExtractionPipeline({
      modelGateway,
      memoryStore: this.memoryStore,
      storageLayout,
      logger: this.logger.child({ component: "memory-extraction" })
    });
    this.queryLoop = new QueryLoop({
      modelGateway,
      transcriptStore: this.transcriptStore,
      sessionStore: this.sessionStore,
      sessionMemoryStore: this.sessionMemoryStore,
      memoryStore: this.memoryStore,
      memoryExtractionPipeline: this.memoryExtractionPipeline,
      taskStore: this.taskStore,
      artifactStore: this.artifactStore,
      subagentStore: this.subagentStore,
      logger: this.logger.child({ component: "query-loop" }),
      onSessionUpdated: (workspaceId, session) => {
        this.emitEvent({
          eventType: "session.updated",
          workspaceId,
          payload: { session }
        });
      },
      onMessageCreated: (workspaceId, sessionId, message) => {
        this.emitEvent({
          eventType: "session.message.created",
          workspaceId,
          payload: { sessionId, message }
        });
      },
      onStreamEvent: (workspaceId, sessionId, delta) => {
        this.emitEvent({
          eventType: "session.stream.delta",
          workspaceId,
          payload: { sessionId, delta }
        });
      },
      onTaskUpdated: (workspaceId, task) => {
        this.emitEvent({
          eventType: "task.updated",
          workspaceId,
          payload: { task }
        });
      },
      spawnSubagent: async ({ workspace, parentSession, taskPrompt, title, agentType, contextMode, executionMode }) => {
        const agentDefinition = getAgentDefinition(agentType);
        const startedAt = nowIso();
        const promptId = createId("prompt");
        const task = this.taskStore.createTask(workspace.rootPath, {
          workspaceId: workspace.id,
          sessionId: parentSession.id,
          parentTaskId: parentSession.taskId,
          kind: "subagent",
          title: title?.trim() || `${agentDefinition.agentType} task`,
          input: taskPrompt
        });
        this.emitTaskUpdated(workspace.id, task);

        const childSession = this.sessionStore.createSession(workspace, {
          title: title?.trim() || `${parentSession.title} / ${agentDefinition.agentType}`,
          parentSessionId: parentSession.id,
          kind: "sidechain",
          taskId: task.id
        });
        this.subagentStore.writeMetadata(workspace.rootPath, parentSession.id, childSession.id, {
          agentType: agentDefinition.agentType,
          description: taskPrompt,
          status: "running",
          allowedTools: agentDefinition.tools,
          startedAt,
          contextMode,
          executionMode
        });

        const linkedTask = this.taskStore.updateTask(workspace.rootPath, task.id, {
          childSessionId: childSession.id,
          status: "running"
        });
        this.emitTaskUpdated(workspace.id, linkedTask);

        const contextMessage = buildSubagentContextMessage({
          workspace,
          parentSession,
          contextMode,
          transcriptStore: this.transcriptStore,
          sessionMemoryStore: this.sessionMemoryStore,
          taskStore: this.taskStore
        });
        if (contextMessage) {
          const appendedContextMessage = this.transcriptStore.appendMessage(workspace.rootPath, childSession.id, {
            ...contextMessage,
            isSidechain: true,
            taskId: task.id,
            promptId
          });
          this.emitEvent({
            eventType: "session.message.created",
            workspaceId: workspace.id,
            payload: {
              sessionId: childSession.id,
              message: appendedContextMessage
            }
          });
        }

        const message = this.transcriptStore.appendMessage(workspace.rootPath, childSession.id, {
          role: "user",
          kind: "text",
          contentText: taskPrompt,
          isSidechain: true,
          taskId: task.id,
          promptId
        });
        const updatedChildSession = this.sessionStore.updateSession(workspace.rootPath, childSession.id, {
          latestUserPrompt: taskPrompt,
          latestPromptId: message.promptId ?? null,
          lastMessageAt: message.createdAt,
          messageCount: message.sequenceNo,
          status: "resuming"
        });
        this.emitEvent({
          eventType: "session.created",
          workspaceId: workspace.id,
          payload: {
            session: updatedChildSession,
            sessions: this.sessionStore.listSessions(workspace.rootPath)
          }
        });
        this.emitEvent({
          eventType: "session.message.created",
          workspaceId: workspace.id,
          payload: {
            sessionId: childSession.id,
            message
          }
        });

        const runToCompletion = async () => {
          try {
            await this.runSession({
              workspace,
              sessionId: childSession.id,
              initialUserPrompt: taskPrompt,
              promptId: message.promptId ?? promptId,
              resumeReason: "subagent_completion"
            });
          } catch (error) {
            const errorText = error instanceof Error ? error.message : "Subagent failed unexpectedly.";
            this.subagentStore.updateMetadata(workspace.rootPath, parentSession.id, childSession.id, {
              status: "failed",
              completedAt: nowIso(),
              errorText
            });
            const failedTask = this.taskStore.updateTask(workspace.rootPath, task.id, {
              latestSummary: errorText,
              status: "failed",
              errorText
            });
            this.emitTaskUpdated(workspace.id, failedTask);
            throw error;
          }

          const childMessages = this.transcriptStore.listMessages(workspace.rootPath, childSession.id);
          const summary =
            [...childMessages]
              .reverse()
              .find((entry) => entry.role === "assistant" && ["text", "status", "error"].includes(entry.kind))?.contentText ??
            "Subagent completed without a final text summary.";
          const completedChildSession = this.sessionStore.getSession(workspace.rootPath, childSession.id);
          const failed = completedChildSession?.status === "error";
          const requiresAction = completedChildSession?.status === "requires_action" ||
            completedChildSession?.status === "waiting_user";
          const handoff = buildSubagentHandoff({
            summary,
            agentType: agentDefinition.agentType,
            childSessionId: childSession.id,
            taskId: task.id,
            messages: childMessages,
            failed,
            requiresAction
          });
          this.subagentStore.updateMetadata(workspace.rootPath, parentSession.id, childSession.id, {
            status: failed ? "failed" : "completed",
            completedAt: nowIso(),
            summary,
            errorText: failed ? summary : undefined,
            handoff
          });

          const completedTask = this.taskStore.updateTask(workspace.rootPath, task.id, {
            latestSummary: summary,
            status: failed ? "failed" : "completed",
            errorText: failed ? summary : null
          });
          this.emitTaskUpdated(workspace.id, completedTask);
          return {
            childSessionId: childSession.id,
            taskId: task.id,
            summary,
            status: (failed ? "failed" : "completed") as "failed" | "completed",
            handoff
          };
        };

        if (executionMode === "background") {
          void runToCompletion().catch((error) => {
            this.logger.warn(
              { err: error, childSessionId: childSession.id, taskId: task.id },
              "Background subagent failed"
            );
          });
          return {
            childSessionId: childSession.id,
            taskId: task.id,
            summary: `Started ${agentDefinition.agentType} background task.`,
            status: "running" as const
          };
        }

        return runToCompletion();
      },
      settings: queryLoopSettings
    });

    this.logger.info(
      {
        dataRoot: this.dataRoot,
        repoRoot: options.repoRoot ? path.resolve(options.repoRoot) : null,
        runtime: resolveProcessRuntimeInfo(process.argv[1] ?? null),
        queryLoop: queryLoopSettings
      },
      "Runtime initialized"
    );
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.events.on("runtime-event", listener);
    return () => {
      this.events.off("runtime-event", listener);
    };
  }

  openWorkspace(rootPath: string): OpenWorkspaceResult {
    const normalizedRootPath = path.resolve(rootPath);
    const workspace = this.sessionStore.upsertWorkspace(normalizedRootPath);
    const currentSession = this.sessionStore.getOrCreateLatestSession(workspace);
    const sessions = this.sessionStore.listSessions(workspace.rootPath);
    const tasks = this.taskStore.listTasks(workspace.rootPath);
    const messages = this.transcriptStore.listMessages(workspace.rootPath, currentSession.id);

    this.workspaceRoots.set(workspace.id, workspace.rootPath);
    this.emitEvent({
      eventType: "workspace.updated",
      workspaceId: workspace.id,
      payload: {
        workspace,
        currentSession,
        sessions,
        tasks
      }
    });

    if (!this.runningSessions.has(currentSession.id) && this.shouldResumeSession(currentSession)) {
      void this.runSession({
        workspace,
        sessionId: currentSession.id,
        initialUserPrompt:
          currentSession.latestUserPrompt ?? this.inferLatestUserPrompt(workspace.rootPath, currentSession.id),
        promptId: currentSession.latestPromptId ?? createId("prompt"),
        resumeReason: "workspace_reopen"
      });
    }

    return {
      workspace,
      currentSession,
      sessions,
      tasks,
      messages
    };
  }

  createSession(input: CreateSessionInput): CreateSessionResult {
    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    const workspace = this.getWorkspaceSnapshot(input.workspaceId, workspaceRoot);
    const session = this.sessionStore.createSession(workspace, {
      title: input.title,
      parentSessionId: input.parentSessionId,
      kind: input.kind,
      taskId: input.taskId
    });
    const sessions = this.sessionStore.listSessions(workspaceRoot);

    this.emitEvent({
      eventType: "session.created",
      workspaceId: input.workspaceId,
      payload: {
        session,
        sessions
      }
    });

    this.emitEvent({
      eventType: "session.selected",
      workspaceId: input.workspaceId,
      payload: {
        session,
        sessions,
        messages: []
      }
    });

    return {
      session,
      sessions,
      messages: []
    };
  }

  selectSession(input: SelectSessionInput): SelectSessionResult {
    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    const session = this.sessionStore.selectSession(workspaceRoot, input.sessionId);
    const sessions = this.sessionStore.listSessions(workspaceRoot);
    const messages = this.transcriptStore.listMessages(workspaceRoot, input.sessionId);

    this.emitEvent({
      eventType: "session.selected",
      workspaceId: input.workspaceId,
      payload: {
        session,
        sessions,
        messages
      }
    });

    return {
      session,
      sessions,
      messages
    };
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    return this.appendUserMessageAndRun(input);
  }

  async continueSession(input: ContinueSessionInput): Promise<ContinueSessionResult> {
    return this.appendUserMessageAndRun(input);
  }

  private async appendUserMessageAndRun(input: {
    workspaceId: string;
    sessionId: string;
    content: string;
  }): Promise<SendMessageResult> {
    const content = input.content.trim();
    if (!content) {
      throw new Error("Message content is required.");
    }

    const workspaceRoot = this.getWorkspaceRoot(input.workspaceId);
    if (this.runningSessions.has(input.sessionId)) {
      throw new Error("The session is still running. Wait for the current turn to finish.");
    }

    const session = this.sessionStore.getSession(workspaceRoot, input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }

    const queuedSession = this.sessionStore.updateSession(workspaceRoot, input.sessionId, {
      status: session.status === "waiting_user" ? "retrying" : "querying_model"
    });
    this.emitEvent({
      eventType: "session.updated",
      workspaceId: input.workspaceId,
      payload: { session: queuedSession }
    });

    const message = this.transcriptStore.appendMessage(workspaceRoot, input.sessionId, {
      role: "user",
      kind: "text",
      contentText: content,
      isSidechain: session.kind === "sidechain",
      taskId: session.taskId,
      promptId: createId("prompt")
    });
    const updatedSession = this.sessionStore.updateSession(workspaceRoot, input.sessionId, {
      latestUserPrompt: content,
      latestPromptId: message.promptId ?? null,
      lastMessageAt: message.createdAt,
      messageCount: message.sequenceNo
    });
    this.emitEvent({
      eventType: "session.updated",
      workspaceId: input.workspaceId,
      payload: { session: updatedSession }
    });
    this.emitEvent({
      eventType: "session.message.created",
      workspaceId: input.workspaceId,
      payload: {
        sessionId: input.sessionId,
        message
      }
    });

    void this.runSession({
      workspace: this.getWorkspaceSnapshot(input.workspaceId, workspaceRoot),
      sessionId: input.sessionId,
      initialUserPrompt: content,
      promptId: message.promptId ?? createId("prompt"),
      resumeReason: "fresh_user_message"
    });

    return {
      session: updatedSession,
      message
    };
  }

  private getWorkspaceRoot(workspaceId: string): string {
    const workspaceRoot = this.workspaceRoots.get(workspaceId);
    if (!workspaceRoot) {
      throw new Error("Workspace is not open.");
    }

    return workspaceRoot;
  }

  private shouldResumeSession(session: {
    status: string;
  }): boolean {
    return !["idle", "waiting_user", "requires_action", "error"].includes(session.status);
  }

  private inferLatestUserPrompt(workspaceRoot: string, sessionId: string): string {
    const messages = this.transcriptStore.listMessages(workspaceRoot, sessionId);
    return (
      [...messages].reverse().find((message) => message.role === "user" && message.kind === "text")
        ?.contentText ?? "Continue the existing session."
    );
  }

  private emitTaskUpdated(workspaceId: string, task: TaskSnapshot): void {
    this.emitEvent({
      eventType: "task.updated",
      workspaceId,
      payload: { task }
    });
  }

  private async runSession(input: {
    workspace: WorkspaceSnapshot;
    sessionId: string;
    initialUserPrompt: string;
    promptId: string;
    resumeReason: "fresh_user_message" | "workspace_reopen" | "subagent_completion";
  }): Promise<void> {
    if (this.runningSessions.has(input.sessionId)) {
      return;
    }

    this.runningSessions.add(input.sessionId);
    try {
      await this.queryLoop.run(input);
    } finally {
      this.runningSessions.delete(input.sessionId);
    }
  }

  private getWorkspaceSnapshot(workspaceId: string, workspaceRoot: string): WorkspaceSnapshot {
    return {
      id: workspaceId,
      name: path.basename(workspaceRoot),
      rootPath: workspaceRoot,
      lastOpenedAt: nowIso()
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
}

export function createPaopaoRuntime(options?: RuntimeOptions): PaopaoRuntime {
  return new PaopaoRuntime(options);
}
