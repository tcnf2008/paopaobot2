import type { TaskRunSnapshot } from "@paopao/shared";
import type { Logger } from "pino";
import { ModelGateway } from "../model/gateway.ts";
import type { PlannerTrace } from "../model/types.ts";
import { summarizePlannerPromptPackage, type PlannerPromptPackage } from "../planning/prompt.ts";
import {
  executeToolPlan,
  planToolPrompt,
  type ToolCallPlan
} from "../tooling/registry.ts";
import { CommitPipeline } from "./CommitPipeline.ts";
import { ContextBuilder } from "./ContextBuilder.ts";
import { SafetyGuard } from "./SafetyGuard.ts";
import type { CompletedToolRun, HarnessPersistenceAdapter } from "./types.ts";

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
      completedToolRuns: CompletedToolRun[];
      harnessFinalText: string | null;
      nextStepIndex: number;
    };

type LoopControllerFailureContext = {
  planStepId: string | null;
  plannerPromptPackage: PlannerPromptPackage | null;
  plannerTrace: PlannerTrace | null;
  plannerStatusLine: string;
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
    let planStepId: string | null = null;
    let plannerPromptPackage: PlannerPromptPackage | null = null;
    let plannerTrace: PlannerTrace | null = null;
    let plannerStatusLine = "Planner: local parser";
    let toolPlan: ToolCallPlan | null = null;
    let toolStepId: string | null = null;
    let invocationId: string | null = null;
    let toolUseId: string | null = null;
    let toolStartedAt = 0;
    let harnessFinalText: string | null = null;
    let nextStepIndex = this.persistence.getNextStepIndex(input.taskRun.id);
    const completedToolRuns: CompletedToolRun[] = [];

    try {
      for (
        let iteration = 1;
        iteration <= LoopController.MAX_TOOL_ITERATIONS;
        iteration += 1
      ) {
        this.commitPipeline.updateRunPhase(input.workspaceId, input.taskRun.id, "model_turn");

        const planStep = this.persistence.createStep({
          taskId: input.taskId,
          taskRunId: input.taskRun.id,
          stepIndex: nextStepIndex,
          kind: "assistant_turn",
          title:
            iteration === 1
              ? "Run assistant turn and choose the next action"
              : `Run next assistant turn (${iteration})`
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
        plannerPromptPackage = this.contextBuilder.buildPlannerContext({
          userPrompt: input.prompt,
          workspaceRoot: input.workspaceRoot,
          iterationNo: iteration,
          priorToolResults: completedToolRuns
        });

        let plannedToolCallId: string | null = null;

        if (this.modelGateway.hasPlanner) {
          try {
            const plannerDecision = await this.modelGateway.planWithTools({
              promptPackage: plannerPromptPackage,
              workspaceRoot: input.workspaceRoot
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
            workspaceRoot: input.workspaceRoot
          });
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
            return {
              status: "waiting_user",
              attentionMessage: buildAttentionMessage(input.prompt)
            };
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
    } catch (error) {
      throw new LoopControllerExecutionError(
        error instanceof Error ? error.message : "Tool execution failed.",
        {
          planStepId,
          plannerPromptPackage,
          plannerTrace,
          plannerStatusLine,
          toolPlan,
          toolStepId,
          invocationId,
          toolUseId,
          toolStartedAt
        },
        { cause: error }
      );
    }

    return {
      status: "ready_for_validation",
      completedToolRuns,
      harnessFinalText,
      nextStepIndex
    };
  }
}
