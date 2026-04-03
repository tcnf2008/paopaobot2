import type { TaskRunSnapshot } from "@paopao/shared";
import type { Logger } from "pino";
import { ModelGateway } from "../model/gateway.ts";
import type { AgentTurnTrace } from "../model/types.ts";
import {
  summarizeAgentTurnPromptPackage,
  type AgentTurnPromptPackage
} from "../planning/prompt.ts";
import {
  executeToolPlan,
  planToolPrompt,
  type ToolCallPlan
} from "../tooling/registry.ts";
import { CommitPipeline } from "./CommitPipeline.ts";
import { ContextBuilder } from "./ContextBuilder.ts";
import { SafetyGuard } from "./SafetyGuard.ts";
import type { HarnessPersistenceAdapter } from "./types.ts";

function buildAttentionMessage(userPrompt: string): string {
  return [
    "The harness cannot continue yet.",
    "It needs a more specific instruction or a concrete next action.",
    `Current goal: ${userPrompt}`
  ].join("\n");
}

type LoopControllerResult =
  | {
      status: "waiting_user";
      attentionMessage: string;
    }
  | {
      status: "ready_for_validation";
      harnessFinalText: string | null;
      nextStepIndex: number;
    };

type LoopControllerFailureContext = {
  assistantTurnStepId: string | null;
  agentTurnPromptPackage: AgentTurnPromptPackage | null;
  agentTurnTrace: AgentTurnTrace | null;
  agentTurnStatusLine: string;
  toolPlan: ToolCallPlan | null;
  toolStepId: string | null;
  invocationId: string | null;
  toolUseId: string | null;
  toolStartedAt: number;
};

export class LoopControllerExecutionError extends Error {
  constructor(
    message: string,
    readonly context: LoopControllerFailureContext,
    options?: { cause?: unknown }
  ) {
    super(message);
    this.name = "LoopControllerExecutionError";
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export class LoopController {
  private static readonly MAX_TOOL_ITERATIONS = 4;

  constructor(
    private readonly persistence: HarnessPersistenceAdapter,
    private readonly modelGateway: ModelGateway,
    private readonly commitPipeline: CommitPipeline,
    private readonly contextBuilder: ContextBuilder,
    private readonly safetyGuard: SafetyGuard,
    private readonly logger: Logger
  ) {}

  async run(input: {
    workspaceId: string;
    conversationId: string;
    taskId: string;
    prompt: string;
    taskRun: TaskRunSnapshot;
    workspaceRoot: string;
  }): Promise<LoopControllerResult> {
    let assistantTurnStepId: string | null = null;
    let agentTurnPromptPackage: AgentTurnPromptPackage | null = null;
    let agentTurnTrace: AgentTurnTrace | null = null;
    let agentTurnStatusLine = "Assistant turn: local parser";
    let toolPlan: ToolCallPlan | null = null;
    let toolStepId: string | null = null;
    let invocationId: string | null = null;
    let toolUseId: string | null = null;
    let toolStartedAt = 0;
    let harnessFinalText: string | null = null;
    let nextStepIndex = this.persistence.getNextStepIndex(input.taskRun.id);
    let transcriptToolRuns = this.contextBuilder.extractCompletedToolRunsFromTranscript(
      this.persistence.getTaskTranscriptMessages({
        conversationId: input.conversationId,
        taskId: input.taskId
      })
    );

    try {
      for (
        let iteration = 1;
        iteration <= LoopController.MAX_TOOL_ITERATIONS;
        iteration += 1
      ) {
        this.commitPipeline.updateRunPhase(input.workspaceId, input.taskRun.id, "model_turn");

        const assistantTurnStep = this.persistence.createStep({
          taskId: input.taskId,
          taskRunId: input.taskRun.id,
          stepIndex: nextStepIndex,
          kind: "assistant_turn",
          title:
            iteration === 1
              ? "Run assistant turn and choose the next action"
              : `Run next assistant turn (${iteration})`
        });
        assistantTurnStepId = assistantTurnStep.id;
        nextStepIndex += 1;

        this.persistence.emitEvent({
          eventType: "task.step.created",
          workspaceId: input.workspaceId,
          payload: { step: assistantTurnStep }
        });

        toolPlan = null;
        toolStepId = null;
        invocationId = null;
        toolUseId = null;
        agentTurnTrace = null;
        harnessFinalText = null;
        const transcriptMessages = this.persistence.getTaskTranscriptMessages({
          conversationId: input.conversationId,
          taskId: input.taskId
        });
        transcriptToolRuns =
          this.contextBuilder.extractCompletedToolRunsFromTranscript(transcriptMessages);
        agentTurnPromptPackage = this.contextBuilder.buildAgentTurnContext({
          fallbackUserPrompt: input.prompt,
          workspaceRoot: input.workspaceRoot,
          iterationNo: iteration,
          transcriptMessages
        });

        let plannedToolCallId: string | null = null;

        if (this.modelGateway.hasAgentTurn) {
          try {
            const assistantTurnDecision = await this.modelGateway.runAgentTurn({
              promptPackage: agentTurnPromptPackage,
              workspaceRoot: input.workspaceRoot
            });

            if (assistantTurnDecision) {
              agentTurnTrace = assistantTurnDecision.trace;

              if (assistantTurnDecision.plan) {
                toolPlan = assistantTurnDecision.plan;
                plannedToolCallId = assistantTurnDecision.toolCallId;
                agentTurnStatusLine = `Assistant turn: ${assistantTurnDecision.turnLabel}`;
              } else if (assistantTurnDecision.assistantText?.trim()) {
                harnessFinalText = assistantTurnDecision.assistantText.trim();
                agentTurnStatusLine = `Assistant turn: ${assistantTurnDecision.turnLabel} returned final text`;
              } else {
                agentTurnStatusLine =
                  `Assistant turn: ${assistantTurnDecision.turnLabel} returned no tool call`;
              }
            }
          } catch (error) {
            agentTurnStatusLine = `Assistant turn: LLM unavailable, fell back to local parser (${error instanceof Error ? error.message : "unknown error"})`;
          }
        }

        if (!toolPlan && iteration === 1) {
          toolPlan = planToolPrompt(input.prompt, {
            workspaceRoot: input.workspaceRoot
          });
        }

        if (!toolPlan) {
          const completedAssistantTurnStep = this.persistence.updateStep(assistantTurnStep.id, {
            status: "succeeded",
            outputPreview: [
              summarizeAgentTurnPromptPackage(agentTurnPromptPackage),
              agentTurnStatusLine,
              harnessFinalText
                ? "Model returned final text. Stop the loop."
                : transcriptToolRuns.length > 0
                  ? "No further tool call selected. Move to final answer."
                  : "No tool call selected."
            ].join("\n"),
            outputData: {
              agent_turn_status: agentTurnStatusLine,
              available_tools: agentTurnPromptPackage.availableToolNames,
              selected_tool_name: null,
              selected_input_json: null,
              agent_turn_trace: agentTurnTrace,
              final_text: harnessFinalText
            }
          });

          this.persistence.emitEvent({
            eventType: "task.step.updated",
            workspaceId: input.workspaceId,
            payload: { step: completedAssistantTurnStep }
          });

          if (transcriptToolRuns.length === 0 && !harnessFinalText) {
            return {
              status: "waiting_user",
              attentionMessage: buildAttentionMessage(input.prompt)
            };
          }

          break;
        }

        const completedAssistantTurnStep = this.persistence.updateStep(assistantTurnStep.id, {
          status: "succeeded",
          outputPreview: [
            summarizeAgentTurnPromptPackage(agentTurnPromptPackage),
            agentTurnStatusLine,
            `Planned ${toolPlan.toolName}: ${toolPlan.inputSummary}`
          ].join("\n"),
          outputData: {
            agent_turn_status: agentTurnStatusLine,
            available_tools: agentTurnPromptPackage.availableToolNames,
            selected_tool_name: toolPlan.toolName,
            selected_input_json: toolPlan.inputJson,
            agent_turn_trace: agentTurnTrace
          }
        });

        this.persistence.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: { step: completedAssistantTurnStep }
        });

        this.commitPipeline.updateRunPhase(input.workspaceId, input.taskRun.id, "executing");
        this.safetyGuard.assertToolExecutionAllowed({
          taskId: input.taskId,
          runId: input.taskRun.id,
          plan: toolPlan
        });

        const toolStep = this.persistence.createStep({
          taskId: input.taskId,
          taskRunId: input.taskRun.id,
          stepIndex: nextStepIndex,
          kind: "tool",
          title: toolPlan.stepTitle
        });
        toolStepId = toolStep.id;
        nextStepIndex += 1;

        this.persistence.emitEvent({
          eventType: "task.step.created",
          workspaceId: input.workspaceId,
          payload: { step: toolStep }
        });

        const invocation = this.persistence.createToolInvocation({
          taskId: input.taskId,
          taskRunId: input.taskRun.id,
          stepId: toolStep.id,
          plan: toolPlan
        });
        invocationId = invocation.id;
        toolUseId = invocation.toolUseId;

        this.commitPipeline.publishConversationMessage({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          taskId: input.taskId,
          role: "assistant",
          messageType: "tool_use",
          contentText: `Calling ${toolPlan.toolName}: ${toolPlan.inputSummary}`,
          contentJson: {
            toolCallId: plannedToolCallId ?? invocation.toolUseId,
            toolName: toolPlan.toolName,
            arguments: toolPlan.input,
            inputSummary: toolPlan.inputSummary,
            decisionSource: plannedToolCallId ? "model" : "local_fallback"
          }
        });

        this.logger.info(
          {
            taskId: input.taskId,
            runId: input.taskRun.id,
            toolName: toolPlan.toolName,
            inputSummary: toolPlan.inputSummary
          },
          "Executing tool"
        );

        toolStartedAt = Date.now();
        const toolResult = await executeToolPlan(toolPlan, {
          workspaceRoot: input.workspaceRoot
        });
        const durationMs = Date.now() - toolStartedAt;

        const completedInvocation = this.persistence.completeToolInvocationSuccess({
          invocationId: invocation.id,
          toolUseId: invocation.toolUseId,
          taskId: input.taskId,
          taskRunId: input.taskRun.id,
          workspaceId: input.workspaceId,
          plan: toolPlan,
          result: toolResult,
          durationMs
        });

        if (completedInvocation.artifact) {
          this.persistence.emitEvent({
            eventType: "artifact.created",
            workspaceId: input.workspaceId,
            payload: {
              artifact: completedInvocation.artifact
            }
          });
        }

        const completedToolStep = this.persistence.updateStep(toolStep.id, {
          status: "succeeded",
          outputPreview: toolResult.preview
        });
        this.persistence.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: { step: completedToolStep }
        });

        this.commitPipeline.publishConversationMessage({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          taskId: input.taskId,
          role: "tool",
          messageType: "tool_result",
          contentText: toolResult.preview,
          contentJson: {
            toolCallId: plannedToolCallId ?? invocation.toolUseId,
            toolName: toolPlan.toolName,
            toolResult: toolResult.llmContent,
            outputArtifactId: completedInvocation.invocation.outputArtifactId
          }
        });
        this.logger.info(
          {
            taskId: input.taskId,
            runId: input.taskRun.id,
            toolName: toolPlan.toolName,
            durationMs,
            artifactId: completedInvocation.invocation.outputArtifactId
          },
          "Tool execution completed"
        );

        if (!this.modelGateway.hasAgentTurn) {
          break;
        }
      }
    } catch (error) {
      throw new LoopControllerExecutionError(
        error instanceof Error ? error.message : "Tool execution failed.",
        {
          assistantTurnStepId,
          agentTurnPromptPackage,
          agentTurnTrace,
          agentTurnStatusLine,
          toolPlan,
          toolStepId,
          invocationId,
          toolUseId,
          toolStartedAt
        },
        { cause: error }
      );
    }

    const finalTranscriptMessages = this.persistence.getTaskTranscriptMessages({
      conversationId: input.conversationId,
      taskId: input.taskId
    });
    const finalTranscriptToolRuns =
      this.contextBuilder.extractCompletedToolRunsFromTranscript(finalTranscriptMessages);

    return {
      status: "ready_for_validation",
      harnessFinalText,
      nextStepIndex
    };
  }
}
