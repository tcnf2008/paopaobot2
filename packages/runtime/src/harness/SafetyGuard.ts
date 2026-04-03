import type { Logger } from "pino";
import { getToolByName, type ToolCallPlan } from "../tooling/registry.ts";

export class SafetyGuard {
  constructor(private readonly logger: Logger) {}

  assertToolExecutionAllowed(input: {
    taskId: string;
    runId: string;
    plan: ToolCallPlan;
  }): void {
    const tool = getToolByName(input.plan.toolName);

    this.logger.debug(
      {
        taskId: input.taskId,
        runId: input.runId,
        toolName: tool.name,
        isReadOnly: tool.isReadOnly,
        isDestructive: tool.isDestructive,
        isConcurrencySafe: tool.isConcurrencySafe
      },
      "Safety guard inspected tool plan"
    );
  }
}
