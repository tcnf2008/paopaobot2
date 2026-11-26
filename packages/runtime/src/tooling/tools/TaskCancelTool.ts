import { buildTool } from "../buildTool.ts";
import { coerceOptionalString, coerceRequiredString } from "../common.ts";

type TaskCancelInput = {
  task_id: string;
  reason?: string;
};

export const TaskCancelTool = buildTool({
  name: "TaskCancel",
  description: "取消一条正在运行的持久 task，包括后台 subagent task。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      task_id: {
        type: "string",
        description: "要取消的 task id。"
      },
      reason: {
        type: "string",
        description: "可选的简短原因，会随取消操作一起记录。"
      }
    },
    required: ["task_id"]
  },
  maxResultSizeChars: 8_000,
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): TaskCancelInput {
    return {
      task_id: coerceRequiredString(input.task_id, "task_id"),
      reason: coerceOptionalString(input.reason, "reason")
    };
  },
  getInputSummary(input) {
    return input.task_id;
  },
  getStepTitle(input) {
    return `Cancel task ${input.task_id}`;
  },
  async execute(input, context) {
    if (!context.cancelTask) {
      throw new Error("Task cancellation is not available in this runtime.");
    }
    const task = context.cancelTask({
      workspaceRoot: context.workspaceId ?? context.workspaceRoot,
      taskId: input.task_id,
      reason: input.reason
    });
    const rawOutputText = `Task ${task.id} is now ${task.status}.`;
    return {
      rawOutputText,
      preview: rawOutputText,
      mimeType: "text/plain",
      artifactKind: "task" as const,
      llmContent: {
        task
      }
    };
  }
});
