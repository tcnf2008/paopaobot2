import type {
  SessionSnapshot,
  TaskSnapshot,
  TranscriptMessageSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import type { Logger } from "pino";
import { TaskStore } from "../persistence/TaskStore.ts";
import { SessionStore } from "../persistence/SessionStore.ts";
import { TranscriptStore } from "../persistence/TranscriptStore.ts";
import { ArtifactStore } from "../persistence/ArtifactStore.ts";
import { executeToolPlan, getToolByName, shouldPersistToolResult } from "../tooling/registry.ts";
import { ToolExecutionError } from "../tooling/types.ts";
import type { QueryLoopToolExecution } from "./types.ts";
import { repairTranscriptForRuntime } from "./transcriptProtocol.ts";

type ToolExecutionPipelineOptions = {
  logger: Logger;
  sessionStore: SessionStore;
  transcriptStore: TranscriptStore;
  taskStore: TaskStore;
  artifactStore: ArtifactStore;
  onSessionUpdated: (workspaceId: string, session: SessionSnapshot) => void;
  onMessageCreated: (
    workspaceId: string,
    sessionId: string,
    message: TranscriptMessageSnapshot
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

export class ToolExecutionPipeline {
  constructor(private readonly options: ToolExecutionPipelineOptions) {}

  private getToolUseNarration(execution: QueryLoopToolExecution): string {
    const assistantText = execution.assistantText?.trim() ?? "";
    if (
      assistantText &&
      assistantText.length <= 400 &&
      !/<arg_key>|<arg_value>|<tool_call>|<\/?[A-Za-z_]+>/i.test(assistantText)
    ) {
      return assistantText;
    }

    return `Calling ${execution.plan.toolName}: ${execution.plan.inputSummary}`;
  }

  repairTranscript(workspace: WorkspaceSnapshot, sessionId: string) {
    const messages = this.options.transcriptStore.listMessages(workspace.rootPath, sessionId);
    const repaired = repairTranscriptForRuntime({
      transcriptStore: this.options.transcriptStore,
      workspace,
      sessionId,
      messages
    });

    for (const message of repaired.appendedMessages) {
      this.options.onMessageCreated(workspace.id, sessionId, message);
    }

    return repaired;
  }

  async execute(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution,
    promptId: string | null
  ): Promise<void> {
    const toolUseMessage = this.appendMessage(workspace, session.id, {
      role: "assistant",
      kind: "tool_use",
      contentText: this.getToolUseNarration(execution),
      contentJson: {
        toolCallId: execution.toolCallId,
        toolName: execution.plan.toolName,
        input: execution.plan.input,
        inputSummary: execution.plan.inputSummary,
        trace: execution.trace ?? null
      },
      isSidechain: session.kind === "sidechain",
      taskId: session.taskId,
      promptId
    });

    this.updateSession(workspace, session.id, {
      lastMessageAt: toolUseMessage.createdAt,
      status: execution.plan.toolName === "Subagent" ? "retrying" : "executing_tool",
      latestToolCallId: execution.toolCallId,
      latestToolName: execution.plan.toolName,
      messageCount: toolUseMessage.sequenceNo
    });

    try {
      const executionContext = {
        workspaceRoot: workspace.rootPath,
        sessionId: session.id,
        transcriptMessages: this.options.transcriptStore.listMessages(
          workspace.rootPath,
          session.id
        )
      };
      const tool = getToolByName(execution.plan.toolName);
      const validation = await tool.validateInput?.(execution.plan.input, executionContext);
      if (validation && validation.result === false) {
        throw new ToolExecutionError(validation.message, {
          code: validation.code ?? "tool_validation_failed",
          llmContent: validation.llmContent
        });
      }

      const result =
        execution.plan.toolName === "Subagent"
          ? await this.executeSubagentPlan(workspace, session, execution)
          : await executeToolPlan(execution.plan, executionContext);
      const persisted = this.persistToolResultIfNeeded(
        workspace,
        session,
        execution,
        result
      );

      const toolResultMessage = this.appendMessage(workspace, session.id, {
        role: "tool",
        kind: "tool_result",
        contentText: result.preview,
        contentJson: {
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          llmContent: persisted
            ? ("buildPersistedLlmContent" in result &&
              typeof result.buildPersistedLlmContent === "function"
                ? result.buildPersistedLlmContent(persisted)
                : result.llmContent)
            : result.llmContent,
          artifact:
            persisted
              ? {
                  artifactId: persisted.artifactId,
                  path: persisted.storageUri,
                  sizeBytes: persisted.sizeBytes,
                  artifactKind: persisted.artifactKind
                }
              : null
        },
        isSidechain: session.kind === "sidechain",
        taskId: session.taskId,
        promptId
      });

      this.updateSession(workspace, session.id, {
        lastMessageAt: toolResultMessage.createdAt,
        status: result.contextModifier?.requiresAction ? "requires_action" : "retrying",
        messageCount: toolResultMessage.sequenceNo
      });

      let lastAppendedMessage = toolResultMessage;
      for (const extraMessage of result.newMessages ?? []) {
        lastAppendedMessage = this.appendMessage(workspace, session.id, {
          ...extraMessage,
          isSidechain: session.kind === "sidechain",
          taskId: session.taskId,
          promptId
        });
      }

      if (lastAppendedMessage.id !== toolResultMessage.id) {
        this.updateSession(workspace, session.id, {
          lastMessageAt: lastAppendedMessage.createdAt,
          messageCount: lastAppendedMessage.sequenceNo
        });
      }

      if (session.taskId && result.contextModifier?.latestSummary) {
        const task = this.options.taskStore.updateTask(workspace.rootPath, session.taskId, {
          latestSummary: result.contextModifier.latestSummary
        });
        this.options.onTaskUpdated(workspace.id, task);
      }
    } catch (error) {
      this.options.logger.warn(
        { err: error, sessionId: session.id, toolName: execution.plan.toolName },
        "Tool execution failed"
      );
      const errorMessage = this.appendMessage(workspace, session.id, {
        role: "tool",
        kind: "error",
        contentText:
          error instanceof Error ? error.message : `Tool ${execution.plan.toolName} failed.`,
        contentJson: {
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          code: error instanceof ToolExecutionError ? error.code : "tool_failed",
          llmContent: error instanceof ToolExecutionError ? error.llmContent ?? null : null
        },
        isSidechain: session.kind === "sidechain",
        taskId: session.taskId,
        promptId
      });

      this.updateSession(workspace, session.id, {
        lastMessageAt: errorMessage.createdAt,
        status: "retrying",
        messageCount: errorMessage.sequenceNo
      });
    }
  }

  private async executeSubagentPlan(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution
  ) {
    const prompt =
      typeof execution.plan.input.prompt === "string" ? execution.plan.input.prompt : "";
    const title =
      typeof execution.plan.input.title === "string" ? execution.plan.input.title : undefined;
    const sidechain = await this.options.spawnSubagent({
      workspace,
      parentSession: session,
      taskPrompt: prompt,
      title
    });
    const task = this.options.taskStore.getTask(workspace.rootPath, sidechain.taskId);
    if (task) {
      this.options.onTaskUpdated(workspace.id, task);
    }

    return {
      rawOutputText: sidechain.summary,
      preview: sidechain.summary,
      mimeType: "text/plain",
      artifactKind: "task" as const,
      contextModifier: {
        latestSummary: sidechain.summary
      },
      llmContent: {
        child_session_id: sidechain.childSessionId,
        task_id: sidechain.taskId,
        summary: sidechain.summary
      }
    };
  }

  private appendMessage(
    workspace: WorkspaceSnapshot,
    sessionId: string,
    input: {
      role: TranscriptMessageSnapshot["role"];
      kind: TranscriptMessageSnapshot["kind"];
      contentText: string;
      contentJson?: Record<string, unknown>;
      isSidechain?: boolean;
      taskId?: string | null;
      promptId?: string | null;
    }
  ): TranscriptMessageSnapshot {
    const message = this.options.transcriptStore.appendMessage(workspace.rootPath, sessionId, input);
    this.options.onMessageCreated(workspace.id, sessionId, message);
    return message;
  }

  private persistToolResultIfNeeded(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution,
    result: Awaited<ReturnType<typeof executeToolPlan>>
  ) {
    if (
      !result.artifactKind ||
      !("buildPersistedLlmContent" in result) ||
      typeof result.buildPersistedLlmContent !== "function" ||
      !shouldPersistToolResult(execution.plan.toolName, result.rawOutputText)
    ) {
      return null;
    }

    return this.options.artifactStore.persistArtifact({
      rootPath: workspace.rootPath,
      sessionId: session.id,
      mimeType: result.mimeType,
      artifactKind: result.artifactKind,
      rawOutputText: result.rawOutputText,
      preview: result.preview
    });
  }

  private updateSession(
    workspace: WorkspaceSnapshot,
    sessionId: string,
    update: {
      status?: SessionSnapshot["status"];
      lastMessageAt?: string | null;
      messageCount?: number;
      latestToolCallId?: string | null;
      latestToolName?: SessionSnapshot["latestToolName"];
    }
  ): SessionSnapshot {
    const nextSession = this.options.sessionStore.updateSession(workspace.rootPath, sessionId, update);
    this.options.onSessionUpdated(workspace.id, nextSession);
    return nextSession;
  }
}
