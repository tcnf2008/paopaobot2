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
import { executeToolPlan } from "../tooling/registry.ts";
import { ToolExecutionError } from "../tooling/types.ts";
import type { QueryLoopToolExecution } from "./types.ts";
import { repairTranscriptToolPairing } from "./transcriptProtocol.ts";

type ToolExecutionPipelineOptions = {
  logger: Logger;
  sessionStore: SessionStore;
  transcriptStore: TranscriptStore;
  taskStore: TaskStore;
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

  repairTranscript(workspace: WorkspaceSnapshot, sessionId: string): TranscriptMessageSnapshot[] {
    const messages = this.options.transcriptStore.listMessages(workspace.rootPath, sessionId);
    const repaired = repairTranscriptToolPairing(
      this.options.transcriptStore,
      workspace,
      sessionId,
      messages
    );

    for (const message of repaired) {
      this.options.onMessageCreated(workspace.id, sessionId, message);
    }

    return repaired;
  }

  async execute(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    execution: QueryLoopToolExecution
  ): Promise<void> {
    const toolUseMessage = this.appendMessage(workspace, session.id, {
      role: "assistant",
      kind: "tool_use",
      contentText:
        execution.assistantText ??
        `Calling ${execution.plan.toolName}: ${execution.plan.inputSummary}`,
      contentJson: {
        toolCallId: execution.toolCallId,
        toolName: execution.plan.toolName,
        input: execution.plan.input,
        inputSummary: execution.plan.inputSummary,
        trace: execution.trace ?? null
      }
    });

    this.updateSession(workspace, session.id, {
      lastMessageAt: toolUseMessage.createdAt,
      status: execution.plan.toolName === "Subagent" ? "retrying" : "executing_tool",
      latestToolCallId: execution.toolCallId,
      latestToolName: execution.plan.toolName,
      messageCount: toolUseMessage.sequenceNo
    });

    try {
      const result =
        execution.plan.toolName === "Subagent"
          ? await this.executeSubagentPlan(workspace, session, execution)
          : await executeToolPlan(execution.plan, {
              workspaceRoot: workspace.rootPath,
              sessionId: session.id,
              transcriptMessages: this.options.transcriptStore.listMessages(
                workspace.rootPath,
                session.id
              )
            });

      const toolResultMessage = this.appendMessage(workspace, session.id, {
        role: "tool",
        kind: "tool_result",
        contentText: result.preview,
        contentJson: {
          toolCallId: execution.toolCallId,
          toolName: execution.plan.toolName,
          llmContent: result.llmContent
        }
      });

      this.updateSession(workspace, session.id, {
        lastMessageAt: toolResultMessage.createdAt,
        status: "retrying",
        messageCount: toolResultMessage.sequenceNo
      });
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
        }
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
