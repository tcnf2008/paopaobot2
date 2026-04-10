import type { TaskSnapshot } from "@paopao/shared";
import { buildTool } from "../buildTool.ts";
import { coerceOptionalString, coerceRequiredString } from "../common.ts";

type TaskUpdateInput = {
  task_id: string;
  title?: string;
  status?: TaskSnapshot["status"];
  latest_summary?: string;
  error_text?: string;
};

function isTaskStatus(value: string): value is TaskSnapshot["status"] {
  return ["pending", "running", "completed", "failed", "cancelled", "abandoned"].includes(value);
}

export const TaskUpdateTool = buildTool({
  name: "TaskUpdate",
  description: `更新一条显式 task 的标题、状态或摘要。

用法：
- 当显式 task 开始执行、状态推进、被阻塞、完成，或者需要补一段简短进展摘要时，使用 TaskUpdate。
- 更新前优先先用 TaskRead 读取最新状态，避免基于陈旧信息覆盖。
- 一般应及时把开始中的 task 标成 running；通常同一时间只保留一个 running 的显式 task。
- 只有当工作真正完成，并且验证已经完成或验证缺口已在摘要中说清楚时，才标 completed。
- 如果只是部分完成、遇到阻塞、测试失败或仍有未解决问题，不要标 completed。
- 不要把它当成 transcript 执行状态机；它用于任务板层面的可见协作状态。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      task_id: {
        type: "string",
        description: "要更新的 task id。"
      },
      title: {
        type: "string",
        description: "可选；新的 task 标题。"
      },
      status: {
        type: "string",
        enum: ["pending", "running", "completed", "failed", "cancelled", "abandoned"],
        description: "可选；新的 task 状态。"
      },
      latest_summary: {
        type: "string",
        description: "可选；简短进展或结果摘要。"
      },
      error_text: {
        type: "string",
        description: "可选；失败或阻塞原因。"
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
  normalizeInput(input): TaskUpdateInput {
    const rawStatus = coerceOptionalString(input.status, "status");
    if (rawStatus && !isTaskStatus(rawStatus)) {
      throw new Error("status must be a valid task status.");
    }
    return {
      task_id: coerceRequiredString(input.task_id, "task_id"),
      title: coerceOptionalString(input.title, "title"),
      status: rawStatus && isTaskStatus(rawStatus) ? rawStatus : undefined,
      latest_summary: coerceOptionalString(input.latest_summary, "latest_summary"),
      error_text: coerceOptionalString(input.error_text, "error_text")
    };
  },
  validateInput(input) {
    if (
      input.title === undefined
      && input.status === undefined
      && input.latest_summary === undefined
      && input.error_text === undefined
    ) {
      return {
        result: false,
        message: "TaskUpdate requires at least one field to update besides task_id."
      };
    }

    return { result: true };
  },
  getInputSummary(input) {
    return `${input.task_id}${input.status ? ` -> ${input.status}` : ""}`;
  },
  getStepTitle(input) {
    return `Update task ${input.task_id}`;
  },
  async execute(input, context) {
    if (!context.updateTask) {
      throw new Error("Task update is not available in this runtime.");
    }

    const task = context.updateTask({
      workspaceRoot: context.workspaceRoot,
      taskId: input.task_id,
      title: input.title,
      status: input.status,
      latestSummary: input.latest_summary,
      errorText: input.error_text
    });
    const rawOutputText = [
      `Updated task ${task.id}.`,
      `title: ${task.title}`,
      `status: ${task.status}`,
      `phase: ${task.phase}`,
      `verification: ${task.verification.status}`,
      task.latestSummary ? `summary: ${task.latestSummary}` : null,
      task.errorText ? `error: ${task.errorText}` : null
    ].filter(Boolean).join("\n");
    return {
      rawOutputText,
      preview: rawOutputText,
      mimeType: "text/plain",
      artifactKind: "task" as const,
      llmContent: {
        task
      },
      contextModifier: {
        latestSummary: task.latestSummary ?? null
      }
    };
  }
});
