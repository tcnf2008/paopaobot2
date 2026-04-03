import type {
  SessionCompactionSnapshot,
  SessionSnapshot,
  TaskSnapshot,
  TranscriptMessageSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import type { Logger } from "pino";
import { ModelGateway } from "../model/gateway.ts";
import {
  buildQueryTurnPrompt,
  deriveCompactionSummary,
  deriveStructuredCompaction,
  type QueryProtocolMessage
} from "../planning/prompt.ts";
import { SessionStore } from "../persistence/SessionStore.ts";
import { TaskStore } from "../persistence/TaskStore.ts";
import { TranscriptStore } from "../persistence/TranscriptStore.ts";
import { planToolPrompt } from "../tooling/registry.ts";
import { ToolExecutionPipeline } from "./ToolExecutionPipeline.ts";
import type { QueryTurnStreamEvent } from "../model/types.ts";
import type {
  EvaluateTurnInput,
  QueryLoopResumeReason,
  QueryLoopTurnEvaluation
} from "./types.ts";

type QueryLoopOptions = {
  modelGateway: ModelGateway;
  sessionStore: SessionStore;
  transcriptStore: TranscriptStore;
  taskStore: TaskStore;
  logger: Logger;
  onSessionUpdated: (workspaceId: string, session: SessionSnapshot) => void;
  onMessageCreated: (
    workspaceId: string,
    sessionId: string,
    message: TranscriptMessageSnapshot
  ) => void;
  onStreamEvent: (
    workspaceId: string,
    sessionId: string,
    event: QueryTurnStreamEvent
  ) => void;
  onTaskUpdated: (workspaceId: string, task: TaskSnapshot) => void;
  spawnSubagent: (input: {
    workspace: WorkspaceSnapshot;
    parentSession: SessionSnapshot;
    taskPrompt: string;
    title?: string;
  }) => Promise<{
    childSessionId: string;
    taskId: string;
    summary: string;
  }>;
};

type RunInput = {
  workspace: WorkspaceSnapshot;
  sessionId: string;
  initialUserPrompt: string;
  resumeReason?: QueryLoopResumeReason;
};

export class QueryLoop {
  private static readonly MAX_ITERATIONS = 24;

  private static readonly COMPACTION_THRESHOLD = 24;

  private static readonly COMPACTION_RETAIN_RECENT = 12;

  private static readonly MODEL_RETRY_LIMIT = 2;

  private readonly toolPipeline: ToolExecutionPipeline;

  constructor(private readonly options: QueryLoopOptions) {
    this.toolPipeline = new ToolExecutionPipeline({
      logger: options.logger.child({ component: "tool-pipeline" }),
      sessionStore: options.sessionStore,
      transcriptStore: options.transcriptStore,
      taskStore: options.taskStore,
      onSessionUpdated: options.onSessionUpdated,
      onMessageCreated: options.onMessageCreated,
      onTaskUpdated: options.onTaskUpdated,
      spawnSubagent: options.spawnSubagent
    });
  }

  async run(input: RunInput): Promise<void> {
    let modelRetryCount = 0;

    try {
      for (let iteration = 1; iteration <= QueryLoop.MAX_ITERATIONS; iteration += 1) {
        const session = this.getRequiredSession(input.workspace.rootPath, input.sessionId);
        const repairedMessages = this.toolPipeline.repairTranscript(input.workspace, input.sessionId);
        if (repairedMessages.length > 0) {
          this.updateSession(input.workspace, session.id, {
            status: "retrying",
            lastMessageAt: repairedMessages.at(-1)?.createdAt ?? session.lastMessageAt,
            messageCount:
              repairedMessages.at(-1)?.sequenceNo ??
              this.options.transcriptStore.listMessages(input.workspace.rootPath, input.sessionId).length
          });
        }

        const compaction = this.options.transcriptStore.readCompaction(
          input.workspace.rootPath,
          input.sessionId
        );
        const messages = this.options.transcriptStore.listMessages(
          input.workspace.rootPath,
          input.sessionId
        );

        await this.compactTranscriptIfNeeded(input.workspace, session, messages, compaction);

        const refreshedSession = this.getRequiredSession(input.workspace.rootPath, input.sessionId);
        const refreshedCompaction = this.options.transcriptStore.readCompaction(
          input.workspace.rootPath,
          input.sessionId
        );
        const visibleMessages = this.getVisibleTranscript(
          input.workspace.rootPath,
          input.sessionId,
          refreshedCompaction
        );

        this.updateSession(input.workspace, refreshedSession.id, {
          status: input.resumeReason === "workspace_reopen" && iteration === 1 ? "resuming" : "querying_model"
        });

        const activeTask = refreshedSession.taskId
          ? this.options.taskStore.getTask(input.workspace.rootPath, refreshedSession.taskId)
          : null;
        const prompt = buildQueryTurnPrompt({
          workspaceRoot: input.workspace.rootPath,
          iterationNo: iteration,
          session: refreshedSession,
          activeTask,
          transcriptMessages: this.toQueryProtocolMessages(visibleMessages),
          compaction: refreshedCompaction,
          contextNotes: this.buildContextNotes(refreshedSession, activeTask)
        });

        let decision = null;
        try {
          if (this.options.modelGateway.hasQueryTurn) {
            decision = await this.options.modelGateway.runQueryTurn({
              prompt,
              workspaceRoot: input.workspace.rootPath,
              onStreamEvent: (event) => {
                this.options.onStreamEvent(input.workspace.id, input.sessionId, event);
              }
            });
          }
          modelRetryCount = 0;
        } catch (error) {
          modelRetryCount += 1;
          this.options.logger.warn(
            { err: error, sessionId: input.sessionId, modelRetryCount },
            "Model turn failed"
          );
          if (modelRetryCount <= QueryLoop.MODEL_RETRY_LIMIT) {
            this.updateSession(input.workspace, refreshedSession.id, {
              status: "retrying"
            });
            continue;
          }

          throw error;
        }

        const evaluation = this.evaluateTurn({
          decision,
          fallbackPlan:
            iteration === 1
              ? planToolPrompt(input.initialUserPrompt, {
                  workspaceRoot: input.workspace.rootPath
                })
              : null,
          lastUserPrompt: input.initialUserPrompt,
          iterationNo: iteration
        });

        if (evaluation.transition === "continue_with_tool") {
          await this.toolPipeline.execute(input.workspace, refreshedSession, evaluation.execution);
          continue;
        }

        if (evaluation.transition === "respond_to_user") {
          const finalMessage = this.appendMessage(input.workspace, input.sessionId, {
            role: "assistant",
            kind: "text",
            contentText: evaluation.assistantText,
            contentJson: evaluation.trace ? { trace: evaluation.trace } : undefined
          });
          this.finishSession(input.workspace, refreshedSession, finalMessage.createdAt, "idle");
          return;
        }

        if (evaluation.transition === "await_user") {
          const waitingMessage = this.appendMessage(input.workspace, input.sessionId, {
            role: "assistant",
            kind: "status",
            contentText: evaluation.assistantText,
            contentJson: evaluation.trace ? { trace: evaluation.trace } : undefined
          });
          this.finishSession(input.workspace, refreshedSession, waitingMessage.createdAt, "waiting_user");
          return;
        }

        const errorMessage = this.appendMessage(input.workspace, input.sessionId, {
          role: "assistant",
          kind: "error",
          contentText: evaluation.errorText,
          contentJson: evaluation.trace ? { trace: evaluation.trace } : undefined
        });
        this.finishSession(input.workspace, refreshedSession, errorMessage.createdAt, "error");
        return;
      }

      const session = this.getRequiredSession(input.workspace.rootPath, input.sessionId);
      const stoppedMessage = this.appendMessage(input.workspace, input.sessionId, {
        role: "assistant",
        kind: "error",
        contentText: "Stopped after reaching the maximum number of tool iterations."
      });
      this.finishSession(input.workspace, session, stoppedMessage.createdAt, "error");
    } catch (error) {
      this.options.logger.error({ err: error, sessionId: input.sessionId }, "Query loop failed");
      const session = this.options.sessionStore.getSession(input.workspace.rootPath, input.sessionId);
      const failureMessage = this.appendMessage(input.workspace, input.sessionId, {
        role: "assistant",
        kind: "error",
        contentText:
          error instanceof Error ? error.message : "The assistant run failed unexpectedly."
      });
      if (session) {
        this.finishSession(input.workspace, session, failureMessage.createdAt, "error");
      }
    }
  }

  private async compactTranscriptIfNeeded(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    messages: TranscriptMessageSnapshot[],
    existingCompaction: SessionCompactionSnapshot | null
  ): Promise<void> {
    const uncompactedMessages = messages.filter(
      (message) => message.sequenceNo > (existingCompaction?.upToSequenceNo ?? 0)
    );
    if (uncompactedMessages.length <= QueryLoop.COMPACTION_THRESHOLD) {
      return;
    }

    this.updateSession(workspace, session.id, { status: "compacting" });
    const messagesToCompact = uncompactedMessages.slice(
      0,
      Math.max(0, uncompactedMessages.length - QueryLoop.COMPACTION_RETAIN_RECENT)
    );
    if (messagesToCompact.length === 0) {
      this.updateSession(workspace, session.id, { status: "retrying" });
      return;
    }

    const summaryText = deriveCompactionSummary(messagesToCompact);
    const structuredSummary = deriveStructuredCompaction(messagesToCompact);
    const compaction: SessionCompactionSnapshot = {
      sessionId: session.id,
      upToSequenceNo: messagesToCompact[messagesToCompact.length - 1].sequenceNo,
      summaryText: existingCompaction
        ? `${existingCompaction.summaryText}\n\n${summaryText}`
        : summaryText,
      summaryVersion: 2,
      structuredSummary: existingCompaction
        ? {
            facts: [...existingCompaction.structuredSummary.facts, ...structuredSummary.facts].slice(-12),
            completedActions: [
              ...existingCompaction.structuredSummary.completedActions,
              ...structuredSummary.completedActions
            ].slice(-12),
            openQuestions: [
              ...existingCompaction.structuredSummary.openQuestions,
              ...structuredSummary.openQuestions
            ].slice(-12),
            filesTouched: [
              ...existingCompaction.structuredSummary.filesTouched,
              ...structuredSummary.filesTouched
            ].slice(-12),
            taskState: [...existingCompaction.structuredSummary.taskState, ...structuredSummary.taskState].slice(-12)
          }
        : structuredSummary,
      createdAt: new Date().toISOString()
    };
    this.options.transcriptStore.writeCompaction(workspace.rootPath, compaction);
    const summaryMessage = this.appendMessage(workspace, session.id, {
      role: "system",
      kind: "summary",
      contentText: "Transcript compacted for model context.",
      contentJson: {
        upToSequenceNo: compaction.upToSequenceNo,
        summaryVersion: compaction.summaryVersion,
        structuredSummary: compaction.structuredSummary
      }
    });
    this.updateSession(workspace, session.id, {
      status: "retrying",
      lastMessageAt: summaryMessage.createdAt,
      compactedMessageCount: compaction.upToSequenceNo,
      messageCount: messages.length + 1
    });
  }

  private evaluateTurn(input: EvaluateTurnInput): QueryLoopTurnEvaluation {
    const trace = input.decision?.trace ?? null;
    if (input.decision?.plan) {
      return {
        transition: "continue_with_tool",
        execution: {
          plan: input.decision.plan,
          toolCallId: input.decision.toolCallId ?? `toolcall_${Date.now()}`,
          assistantText: input.decision.assistantText?.trim() || null,
          trace
        }
      };
    }

    if (input.fallbackPlan) {
      return {
        transition: "continue_with_tool",
        execution: {
          plan: input.fallbackPlan,
          toolCallId: `fallback_${Date.now()}`,
          assistantText: null,
          trace
        }
      };
    }

    const assistantText = input.decision?.assistantText?.trim() || "";
    if (!assistantText) {
      return {
        transition: "await_user",
        assistantText:
          input.iterationNo > 1
            ? "I reached a state where I need more specific guidance to continue."
            : "I need a more specific instruction or a concrete command to continue.",
        trace
      };
    }

    const looksBlocked =
      /need more|need a more specific|clarify|which file|which path|please provide|cannot continue/i.test(
        assistantText
      );
    if (looksBlocked) {
      return {
        transition: "await_user",
        assistantText,
        trace
      };
    }

    return {
      transition: "respond_to_user",
      assistantText,
      trace
    };
  }

  private buildContextNotes(
    session: SessionSnapshot,
    activeTask: TaskSnapshot | null
  ): string[] {
    const notes: string[] = [];

    if (activeTask) {
      notes.push(
        [
          `Task kind: ${activeTask.kind}.`,
          `Task status: ${activeTask.status}.`,
          `Task input: ${activeTask.input}.`,
          activeTask.latestSummary ? `Task summary: ${activeTask.latestSummary}.` : null
        ]
          .filter(Boolean)
          .join(" ")
      );
    }

    if (session.kind === "sidechain" && session.parentSessionId) {
      notes.push(`This is a sidechain session spawned from parent session ${session.parentSessionId}.`);
    }

    return notes;
  }

  private getVisibleTranscript(
    rootPath: string,
    sessionId: string,
    compaction: SessionCompactionSnapshot | null
  ): TranscriptMessageSnapshot[] {
    return compaction
      ? this.options.transcriptStore.listMessagesAfterSequence(rootPath, sessionId, compaction.upToSequenceNo)
      : this.options.transcriptStore.listMessages(rootPath, sessionId);
  }

  private toQueryProtocolMessages(messages: TranscriptMessageSnapshot[]): QueryProtocolMessage[] {
    const transcript: QueryProtocolMessage[] = [];

    for (const message of messages) {
      if (message.role === "assistant" && message.kind === "tool_use") {
        const toolName =
          typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : null;
        const toolCallId =
          typeof message.contentJson?.toolCallId === "string"
            ? message.contentJson.toolCallId
            : message.id;
        const input = message.contentJson?.input ?? {};

        if (!toolName) {
          continue;
        }

        transcript.push({
          role: "assistant",
          content: message.contentText || null,
          tool_calls: [
            {
              id: toolCallId,
              type: "function",
              function: {
                name: toolName,
                arguments: JSON.stringify(input)
              }
            }
          ]
        });
        continue;
      }

      if (message.role === "tool") {
        transcript.push({
          role: "tool",
          tool_call_id:
            typeof message.contentJson?.toolCallId === "string"
              ? message.contentJson.toolCallId
              : message.id,
          content: message.contentText
        });
        continue;
      }

      if (message.role === "assistant") {
        transcript.push({
          role: "assistant",
          content: message.contentText
        });
        continue;
      }

      transcript.push({
        role: message.role,
        content: message.contentText
      });
    }

    return transcript;
  }

  private getRequiredSession(rootPath: string, sessionId: string): SessionSnapshot {
    const session = this.options.sessionStore.getSession(rootPath, sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    return session;
  }

  private appendMessage(
    workspace: WorkspaceSnapshot,
    sessionId: string,
    input: {
      role: TranscriptMessageSnapshot["role"];
      kind: TranscriptMessageSnapshot["kind"];
      contentText: string;
      contentJson?: Record<string, unknown>;
    }
  ): TranscriptMessageSnapshot {
    const message = this.options.transcriptStore.appendMessage(workspace.rootPath, sessionId, input);
    this.options.onMessageCreated(workspace.id, sessionId, message);
    return message;
  }

  private updateSession(
    workspace: WorkspaceSnapshot,
    sessionId: string,
    update: {
      status?: SessionSnapshot["status"];
      lastMessageAt?: string | null;
      title?: string;
      messageCount?: number;
      compactedMessageCount?: number;
      latestToolCallId?: string | null;
      latestToolName?: SessionSnapshot["latestToolName"];
    }
  ): SessionSnapshot {
    const nextSession = this.options.sessionStore.updateSession(workspace.rootPath, sessionId, update);
    this.options.onSessionUpdated(workspace.id, nextSession);
    return nextSession;
  }

  private finishSession(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    lastMessageAt: string,
    status: SessionSnapshot["status"]
  ): void {
    const finalMessages = this.options.transcriptStore.listMessages(workspace.rootPath, session.id);
    const finalAssistant = [...finalMessages]
      .reverse()
      .find((message) => message.role === "assistant" && ["text", "status", "error"].includes(message.kind));
    const updatedSession = this.updateSession(workspace, session.id, {
      status,
      lastMessageAt,
      messageCount: finalMessages.length
    });

    if (updatedSession.taskId) {
      const task = this.options.taskStore.updateTask(workspace.rootPath, updatedSession.taskId, {
        latestSummary: finalAssistant?.contentText ?? null,
        status: status === "error" ? "failed" : status === "idle" ? "completed" : "running",
        errorText: status === "error" ? finalAssistant?.contentText ?? "Task failed." : null
      });
      this.options.onTaskUpdated(workspace.id, task);
    }
  }
}
