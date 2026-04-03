import type { TaskCommandResult, TaskRunSnapshot } from "@paopao/shared";
import type { Logger } from "pino";
import { ModelGateway } from "../model/gateway.ts";
import { CommitPipeline } from "./CommitPipeline.ts";
import { ContextBuilder } from "./ContextBuilder.ts";
import {
  LoopController,
  LoopControllerExecutionError
} from "./LoopController.ts";
import { RecoveryManager } from "./RecoveryManager.ts";
import { SafetyGuard } from "./SafetyGuard.ts";
import type { HarnessPersistenceAdapter } from "./types.ts";
import { ValidationGate } from "./ValidationGate.ts";

export class HarnessRunner {
  private readonly contextBuilder: ContextBuilder;

  private readonly safetyGuard: SafetyGuard;

  private readonly loopController: LoopController;

  private readonly validationGate: ValidationGate;

  constructor(
    private readonly persistence: HarnessPersistenceAdapter,
    private readonly modelGateway: ModelGateway,
    private readonly commitPipeline: CommitPipeline,
    private readonly recoveryManager: RecoveryManager,
    private readonly logger: Logger
  ) {
    this.contextBuilder = new ContextBuilder();
    this.safetyGuard = new SafetyGuard(
      this.logger.child({ component: "safety-guard" })
    );
    this.loopController = new LoopController(
      this.persistence,
      this.modelGateway,
      this.commitPipeline,
      this.contextBuilder,
      this.safetyGuard,
      this.logger.child({ component: "loop-controller" })
    );
    this.validationGate = new ValidationGate(
      this.persistence,
      this.modelGateway,
      this.contextBuilder,
      this.logger.child({ component: "validation-gate" })
    );
  }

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
    const trimmedUserInput = input.userInput?.trim();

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

    if (trimmedUserInput) {
      this.commitPipeline.publishConversationMessage({
        workspaceId: prepared.execution.workspaceId,
        conversationId: prepared.checkpoint.conversationId,
        taskId: input.taskId,
        role: "user",
        messageType: "text",
        contentText: trimmedUserInput
      });
    }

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
    try {
      const loopResult = await this.loopController.run({
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        taskId: input.taskId,
        prompt: input.prompt,
        taskRun: input.taskRun,
        workspaceRoot
      });

      if (loopResult.status === "waiting_user") {
        this.commitPipeline.suspendForAttention({
          taskId: input.taskId,
          runId: input.taskRun.id,
          workspaceId: input.workspaceId,
          status: "waiting_user",
          reason: "user_input_required",
          message: loopResult.attentionMessage,
          checkpoint: {
            taskId: input.taskId,
            workspaceId: input.workspaceId,
            conversationId: input.conversationId,
            prompt: input.prompt,
            reason: "user_input_required",
            message: loopResult.attentionMessage
          }
        });
        this.commitPipeline.publishConversationMessage({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          taskId: input.taskId,
          role: "assistant",
          messageType: "text",
          contentText: `${loopResult.attentionMessage}\n\nReply with a clearer instruction and then click resume.`
        });
        return;
      }

      this.commitPipeline.updateRunPhase(input.workspaceId, input.taskRun.id, "validating");
      const validationResult = await this.validationGate.finalizeRun({
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        taskRunId: input.taskRun.id,
        userPrompt: input.prompt,
        completedToolRuns: loopResult.completedToolRuns,
        harnessFinalText: loopResult.harnessFinalText,
        nextStepIndex: loopResult.nextStepIndex,
        resumedFromCheckpoint: input.resumedFromCheckpoint
      });

      this.commitPipeline.completeSuccess({
        taskId: input.taskId,
        runId: input.taskRun.id,
        workspaceId: input.workspaceId,
        summaryText: validationResult.summaryText,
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

      if (
        error instanceof LoopControllerExecutionError &&
        error.context.toolPlan &&
        error.context.toolStepId &&
        error.context.invocationId &&
        error.context.toolUseId
      ) {
        this.persistence.completeToolInvocationFailure({
          invocationId: error.context.invocationId,
          errorText,
          durationMs: error.context.toolStartedAt > 0 ? Date.now() - error.context.toolStartedAt : 0
        });

        const completedFailedToolStep = this.persistence.updateStep(error.context.toolStepId, {
          status: "failed",
          outputPreview: errorText
        });
        this.persistence.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: { step: completedFailedToolStep }
        });
      } else if (
        error instanceof LoopControllerExecutionError &&
        error.context.assistantTurnStepId &&
        error.context.agentTurnPromptPackage
      ) {
        const failedAssistantTurnStep = this.persistence.updateStep(
          error.context.assistantTurnStepId,
          {
          status: "failed",
          outputPreview: errorText,
          outputData: {
            agent_turn_status: error.context.agentTurnStatusLine,
            available_tools: error.context.agentTurnPromptPackage.availableToolNames,
            agent_turn_trace: error.context.agentTurnTrace
          }
          }
        );
        this.persistence.emitEvent({
          eventType: "task.step.updated",
          workspaceId: input.workspaceId,
          payload: { step: failedAssistantTurnStep }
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
