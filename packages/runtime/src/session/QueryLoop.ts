import type {
  SessionSnapshot,
  TranscriptMessageSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import type { Logger } from "pino";
import { ModelGateway } from "../model/gateway.ts";
import { buildAgentTurnPromptPackage, type HarnessTranscriptMessage } from "../planning/prompt.ts";
import { executeToolPlan, planToolPrompt } from "../tooling/registry.ts";
import { SessionStore } from "../persistence/SessionStore.ts";
import { TranscriptStore } from "../persistence/TranscriptStore.ts";

type QueryLoopOptions = {
  modelGateway: ModelGateway;
  sessionStore: SessionStore;
  transcriptStore: TranscriptStore;
  logger: Logger;
  onSessionUpdated: (workspaceId: string, session: SessionSnapshot) => void;
  onMessageCreated: (
    workspaceId: string,
    sessionId: string,
    message: TranscriptMessageSnapshot
  ) => void;
};

type RunInput = {
  workspace: WorkspaceSnapshot;
  sessionId: string;
  initialUserPrompt: string;
};

export class QueryLoop {
  private static readonly MAX_ITERATIONS = 24;

  constructor(private readonly options: QueryLoopOptions) {}

  async run(input: RunInput): Promise<void> {
    try {
      for (let iteration = 1; iteration <= QueryLoop.MAX_ITERATIONS; iteration += 1) {
        const session = this.options.sessionStore.getSession(
          input.workspace.rootPath,
          input.sessionId
        );
        if (!session) {
          throw new Error(`Session not found: ${input.sessionId}`);
        }

        const messages = this.options.transcriptStore.listMessages(
          input.workspace.rootPath,
          input.sessionId
        );
        const promptPackage = buildAgentTurnPromptPackage({
          userPrompt: input.initialUserPrompt,
          workspaceRoot: input.workspace.rootPath,
          iterationNo: iteration,
          transcriptMessages: this.toHarnessTranscript(messages)
        });

        let assistantText: string | null = null;
        let toolPlan = null;
        let toolCallId: string | null = null;

        if (this.options.modelGateway.hasAgentTurn) {
          const decision = await this.options.modelGateway.runAgentTurn({
            promptPackage,
            workspaceRoot: input.workspace.rootPath
          });
          assistantText = decision?.assistantText?.trim() || null;
          toolPlan = decision?.plan ?? null;
          toolCallId = decision?.toolCallId ?? null;
        }

        if (!toolPlan && iteration === 1) {
          toolPlan = planToolPrompt(input.initialUserPrompt, {
            workspaceRoot: input.workspace.rootPath
          });
        }

        if (!toolPlan) {
          if (assistantText) {
            const finalMessage = this.appendMessage(input.workspace, input.sessionId, {
              role: "assistant",
              kind: "text",
              contentText: assistantText
            });
            this.finishSession(input.workspace, session, finalMessage.createdAt, "idle");
            return;
          }

          const clarificationText =
            "I need a more specific instruction or a concrete command to continue.";
          const clarificationMessage = this.appendMessage(input.workspace, input.sessionId, {
            role: "assistant",
            kind: "text",
            contentText: clarificationText
          });
          this.finishSession(
            input.workspace,
            session,
            clarificationMessage.createdAt,
            "waiting_user"
          );
          return;
        }

        const toolUseMessage = this.appendMessage(input.workspace, input.sessionId, {
          role: "assistant",
          kind: "tool_use",
          contentText: assistantText ?? `Calling ${toolPlan.toolName}: ${toolPlan.inputSummary}`,
          contentJson: {
            toolCallId,
            toolName: toolPlan.toolName,
            input: toolPlan.input,
            inputSummary: toolPlan.inputSummary
          }
        });
        this.updateSession(input.workspace, session.id, {
          lastMessageAt: toolUseMessage.createdAt,
          status: "running"
        });

        const result = await executeToolPlan(toolPlan, {
          workspaceRoot: input.workspace.rootPath
        });

        const toolResultMessage = this.appendMessage(input.workspace, input.sessionId, {
          role: "tool",
          kind: "tool_result",
          contentText: result.preview,
          contentJson: {
            toolCallId: toolCallId ?? toolUseMessage.id,
            toolName: toolPlan.toolName,
            llmContent: result.llmContent
          }
        });

        this.updateSession(input.workspace, session.id, {
          lastMessageAt: toolResultMessage.createdAt,
          status: "running"
        });
      }

      const stoppedMessage = this.appendMessage(input.workspace, input.sessionId, {
        role: "assistant",
        kind: "error",
        contentText: "Stopped after reaching the maximum number of tool iterations."
      });
      const session = this.options.sessionStore.getSession(input.workspace.rootPath, input.sessionId);
      if (session) {
        this.finishSession(input.workspace, session, stoppedMessage.createdAt, "error");
      }
    } catch (error) {
      this.options.logger.error(
        { err: error, sessionId: input.sessionId },
        "Query loop failed"
      );
      const failureMessage = this.appendMessage(input.workspace, input.sessionId, {
        role: "assistant",
        kind: "error",
        contentText:
          error instanceof Error ? error.message : "The assistant run failed unexpectedly."
      });
      const session = this.options.sessionStore.getSession(input.workspace.rootPath, input.sessionId);
      if (session) {
        this.finishSession(input.workspace, session, failureMessage.createdAt, "error");
      }
    }
  }

  private toHarnessTranscript(
    messages: TranscriptMessageSnapshot[]
  ): HarnessTranscriptMessage[] {
    const transcript: HarnessTranscriptMessage[] = [];

    for (const message of messages) {
      if (message.role === "assistant" && message.kind === "tool_use") {
        const toolName = typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : null;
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
    }
  ): SessionSnapshot {
    const nextSession = this.options.sessionStore.updateSession(
      workspace.rootPath,
      sessionId,
      update
    );
    this.options.onSessionUpdated(workspace.id, nextSession);
    return nextSession;
  }

  private finishSession(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    lastMessageAt: string,
    status: SessionSnapshot["status"]
  ): void {
    this.updateSession(workspace, session.id, {
      status,
      lastMessageAt
    });
  }
}
