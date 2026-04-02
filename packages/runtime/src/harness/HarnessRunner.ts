import type { TaskCommandResult, TaskRunSnapshot } from "@paopao/shared";
import type { Logger } from "pino";
import { buildPlannerPromptPackage, summarizePlannerPromptPackage, type PlannerPromptPackage } from "../planning/prompt.ts";
import { buildAssistantSummaryPromptPackage } from "../summary/prompt.ts";
import {
  executeToolPlan,
  planToolPrompt,
  type ToolCallPlan
} from "../tooling/registry.ts";
import { ModelGateway } from "../model/gateway.ts";
import type { PlannerTrace, SummaryTrace } from "../model/types.ts";
import { CommitPipeline } from "./CommitPipeline.ts";
import { RecoveryManager } from "./RecoveryManager.ts";
import type { CompletedToolRun, HarnessPersistenceAdapter } from "./types.ts";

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
      "Preview:",
      firstRun.toolPreview || "(no output)"
    ].join("\n");
  }

  const lastRun = input.toolRuns[input.toolRuns.length - 1];
  return [
    `Completed ${input.toolRuns.length} tool calls.`,
    `Last tool: ${lastRun.toolName}`,
    `Last input: ${lastRun.toolInputSummary}`,
    "Latest preview:",
    lastRun.toolPreview || "(no output)"
  ].join("\n");
}

function buildAttentionMessage(userPrompt: string): string {
  return [
    "The harness cannot continue yet.",
    "It needs a more specific instruction or a concrete next action.",
    `Current goal: ${userPrompt}`
  ].join("\n");
}

export class HarnessRunner {
  private static readonly MAX_TOOL_ITERATIONS = 4;

  constructor(
    private readonly persistence: HarnessPersistenceAdapter,
    private readonly modelGateway: ModelGateway,
    private readonly commitPipeline: CommitPipeline,
    private readonly recoveryManager: RecoveryManager,
    private readonly logger: Logger
  ) {}

  startTask(input: {
    workspaceId: string;
    conversationId: string;
    taskId: string;
    prompt: string;
  }): void {
    this.logger.info(
      { taskId: input.taskId, workspaceId: input.workspaceId, prompt: input.prompt },
      "Starting harness task"
    );
    const prepared = this.commitPipeline.startNewRun({
      taskId: input.taskId,
      workspaceId: input.workspaceId,
      triggerPayload: {
        reason: "conversation"
      }
    });

    void this.execute({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      taskId: input.taskId,
      prompt: input.prompt,
      taskRun: prepared.taskRun,
      resumedFromCheckpoint: false
    });
  }

  retryTask(taskId: string): TaskCommandResult {
    const prepared = this.recoveryManager.prepareRetry(taskId);
    const conversationId = prepared.execution.conversationId;
    if (!conversationId) {
      throw new Error("Retry requires a task that is linked to a conversation.");
    }

    this.logger.info(
      { taskId, workspaceId: prepared.execution.workspaceId, retryCount: prepared.retryCount },
      "Retry requested"
    );
    this.commitPipeline.queueTask(taskId, "retry");
    const started = this.commitPipeline.startNewRun({
      taskId,
      workspaceId: prepared.execution.workspaceId,
      retryCount: prepared.retryCount,
      triggerPayload: {
        reason: "retry"
      }
    });

    void this.execute({
      workspaceId: prepared.execution.workspaceId,
      conversationId,
      taskId,
      prompt: prepared.execution.goal,
      taskRun: started.taskRun,
      resumedFromCheckpoint: false
    });

    return this.recoveryManager.toCommandResult(taskId, started.taskRun.id);
  }

  resumeTask(input: { taskId: string; userInput?: string }): TaskCommandResult {
    const prepared = this.recoveryManager.prepareResume(input.taskId, input.userInput);

    this.logger.info(
      {
        taskId: input.taskId,
        workspaceId: prepared.execution.workspaceId,
        runId: prepared.taskRunId,
        hasUserInput: Boolean(input.userInput?.trim())
      },
      "Resume requested"
    );
    this.commitPipeline.queueTask(input.taskId);
    const resumed = this.commitPipeline.resumeRun({
      taskId: input.taskId,
      runId: prepared.taskRunId,
      workspaceId: prepared.execution.workspaceId,
      triggerPayload: {
        resumedFromCheckpoint: true,
        reason: prepared.checkpoint.reason
      }
    });

    void this.execute({
      workspaceId: prepared.execution.workspaceId,
      conversationId: prepared.checkpoint.conversationId,
      taskId: input.taskId,
      prompt: prepared.prompt,
      taskRun: resumed.taskRun,
      resumedFromCheckpoint: true
    });

    return this.recoveryManager.toCommandResult(input.taskId, resumed.taskRun.id);
  }

  private async execute(input: {
    workspaceId: string;
    conversationId: string;
    taskId: string;
    prompt: string;
    taskRun: TaskRunSnapshot;
    resumedFromCheckpoint: boolean;
  }): Promise<void> {
    const workspaceRoot = this.persistence.getWorkspaceRoot(input.workspaceId);
    this.logger.info(
      {
        taskId: input.taskId,
        runId: input.taskRun.id,
        workspaceId: input.workspaceId,
        resumedFromCheckpoint: input.resumedFromCheckpoint
      },
      "Harness execution started"
    );
    let planStepId: string | null = null;
    let plannerPromptPackage: PlannerPromptPackage | null = null;
    let plannerTrace: PlannerTrace | null = null;
    let plannerStatusLine = "Planner: local parser";
    let toolPlan: ToolCallPlan | null = null;
    let toolStepId: string | null = null;
    let invocationId: string | null = null;
    let toolUseId: string | null = null;
    let toolStartedAt = 0;
    let summaryTrace: SummaryTrace | null = null;
    let summaryStatusLine = "Summary: fallback template";
    let harnessFinalText: string | null = null;
    let nextStepIndex = this.persistence.getNextStepIndex(input.taskRun.id);
    const completedToolRuns: CompletedToolRun[] = [];

    try {
      for (
        let iteration = 1;
        iteration <= HarnessRunner.MAX_TOOL_ITERATIONS;
        iteration += 1
      ) {
        this.commitPipeline.updateRunPhase(input.workspaceId, input.taskRun.id, "planning");

        const planStep = this.persistence.createStep({
          taskId: input.taskId,
          taskRunId: input.taskRun.id,
          stepIndex: nextStepIndex,
          kind: "plan",
          title:
            iteration === 1
              ? "Parse the user request into a tool plan"
              : `Plan next tool action (${iteration})`
        });
        planStepId = planStep.id;
        nextStepIndex += 1;

        this.persistence.emitEvent({
          eventType: "task.step.created",
          workspaceId: input.workspaceId,
          payload: { step: planStep }
        });

        toolPlan = null;
        toolStepId = null;
        invocationId = null;
        toolUseId = null;
        plannerTrace = null;
        harnessFinalText = null;
        plannerPromptPackage = buildPlannerPromptPackage({
          userPrompt: input.prompt,
          workspaceRoot,
          iterationNo: iteration,
          priorToolResults: completedToolRuns
        });

        let plannedToolCallId: string | null = null;

        if (this.modelGateway.hasPlanner) {
          try {
            const plannerDecision = await this.modelGateway.planWithTools({
              promptPackage: plannerPromptPackage,
              workspaceRoot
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
          toolPlan = planToolPrompt(input.prompt, { workspaceRoot });
        }

        if (!toolPlan) {
          const completedPlanStep = this.persistence.updateStep(planStep.id, {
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

          this.persistence.emitEvent({
            eventType: "task.step.updated",
            workspaceId: input.workspaceId,
            payload: { step: completedPlanStep }
          });

          if (completedToolRuns.length === 0 && !harnessFinalText) {
            const attentionMessage = buildAttentionMessage(input.prompt);
            this.commitPipeline.suspendForAttention({
              taskId: input.taskId,
              runId: input.taskRun.id,
              workspaceId: input.workspaceId,
              status: "waiting_user",
              reason: "user_input_required",
              message: attentionMessage,
              checkpoint: {
                taskId: input.taskId,
                workspaceId: input.workspaceId,
                conversationId: input.conversationId,
                prompt: input.prompt,
                reason: "user_input_required",
                message: attentionMessage
              }
            });
            this.commitPipeline.publishConversationMessage({
              workspaceId: input.workspaceId,
              conversationId: input.conversationId,
              taskId: input.taskId,
              role: "assistant",
              messageType: "summary",
              contentText: `${attentionMessage}\n\nReply with a clearer instruction and then click resume.`
            });
            return;
          }

          break;
        }

        const completedPlanStep = this.persistence.updateStep(planStep.id, {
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

        this.persistence.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: { step: completedPlanStep }
        });

        this.commitPipeline.updateRunPhase(input.workspaceId, input.taskRun.id, "executing");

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
          workspaceRoot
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

        completedToolRuns.push({
          toolCallId: plannedToolCallId ?? invocation.toolUseId,
          toolName: toolPlan.toolName,
          toolInputJson: toolPlan.inputJson,
          toolInputSummary: toolPlan.inputSummary,
          toolPreview: toolResult.preview,
          toolLlmContent: toolResult.llmContent,
          outputArtifactId: completedInvocation.invocation.outputArtifactId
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

        if (!this.modelGateway.hasPlanner) {
          break;
        }
      }

      if (completedToolRuns.length === 0 && !harnessFinalText) {
        throw new Error("No tool call was executed.");
      }

      this.commitPipeline.updateRunPhase(input.workspaceId, input.taskRun.id, "validating");

      const summaryStep = this.persistence.createStep({
        taskId: input.taskId,
        taskRunId: input.taskRun.id,
        stepIndex: nextStepIndex,
        kind: "summary",
        title: "Return execution summary"
      });
      this.persistence.emitEvent({
        eventType: "task.step.created",
        workspaceId: input.workspaceId,
        payload: { step: summaryStep }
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

      const finalSummaryText = summaryText ?? "Task completed.";

      const completedSummaryStep = this.persistence.updateStep(summaryStep.id, {
        status: "succeeded",
        outputPreview: finalSummaryText,
        outputData: {
          summary_status: summaryStatusLine,
          summary_trace: summaryTrace,
          resumed_from_checkpoint: input.resumedFromCheckpoint
        }
      });
      this.persistence.emitEvent({
        eventType: "task.step.updated",
        workspaceId: input.workspaceId,
        payload: { step: completedSummaryStep }
      });

      this.commitPipeline.completeSuccess({
        taskId: input.taskId,
        runId: input.taskRun.id,
        workspaceId: input.workspaceId,
        summaryText: finalSummaryText,
        conversationId: input.conversationId
      });
      this.logger.info(
        { taskId: input.taskId, runId: input.taskRun.id },
        "Harness execution finished"
      );
    } catch (error) {
      const errorText = error instanceof Error ? error.message : "Tool execution failed.";
      this.logger.error(
        { taskId: input.taskId, runId: input.taskRun.id, err: error },
        "Harness execution failed"
      );

      if (toolPlan && toolStepId && invocationId && toolUseId) {
        this.persistence.completeToolInvocationFailure({
          invocationId,
          errorText,
          durationMs: toolStartedAt > 0 ? Date.now() - toolStartedAt : 0
        });

        const completedFailedToolStep = this.persistence.updateStep(toolStepId, {
          status: "failed",
          outputPreview: errorText
        });
        this.persistence.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: { step: completedFailedToolStep }
        });
      } else if (planStepId && plannerPromptPackage) {
        const failedPlanStep = this.persistence.updateStep(planStepId, {
          status: "failed",
          outputPreview: errorText,
          outputData: {
            planner_status: plannerStatusLine,
            available_tools: plannerPromptPackage.availableToolNames,
            planner_trace: plannerTrace
          }
        });
        this.persistence.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: { step: failedPlanStep }
        });
      }

      this.commitPipeline.completeFailure({
        taskId: input.taskId,
        runId: input.taskRun.id,
        workspaceId: input.workspaceId,
        errorText,
        conversationId: input.conversationId
      });
    }
  }
}
