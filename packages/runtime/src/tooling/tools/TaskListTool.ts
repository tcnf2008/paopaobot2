import type { TaskKind, TaskSnapshot } from "@paopao/shared";
import { buildTool } from "../buildTool.ts";
import {
  coerceOptionalInteger,
  coerceOptionalString,
  truncatePreview
} from "../common.ts";

type TaskListInput = {
  status?: TaskSnapshot["status"];
  kind?: TaskKind;
  limit?: number;
};

const TASK_STATUS_ORDER: Record<TaskSnapshot["status"], number> = {
  running: 0,
  pending: 1,
  failed: 2,
  blocked: 3,
  completed: 4
};

function isTaskStatus(value: string): value is TaskSnapshot["status"] {
  return ["pending", "running", "completed", "failed", "blocked"].includes(value);
}

function isTaskKind(value: string): value is TaskKind {
  return value === "user_request" || value === "subagent";
}

export const TaskListTool = buildTool({
  name: "TaskList",
  description: `列出当前 workspace 中的显式 task 和 subagent task。

用法：
- 当需要查看当前有哪些显式工作项、哪些任务正在进行、哪些任务失败/阻塞、以及完成后下一步该接什么时，使用 TaskList。
- 创建 task 前先看一次 TaskList，避免重复建任务。
- 完成某个 task 后，也可以再看一次 TaskList，检查是否有新的可继续工作项。
- 该工具默认不返回隐式内部 task。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      status: {
        type: "string",
        enum: ["pending", "running", "completed", "failed", "blocked"],
        description: "可选；按 task status 过滤。"
      },
      kind: {
        type: "string",
        enum: ["user_request", "subagent"],
        description: "可选；按 task kind 过滤。"
      },
      limit: {
        type: "integer",
        minimum: 1,
        description: "可选；最多返回多少条 task。"
      }
    }
  },
  maxResultSizeChars: 12_000,
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input): TaskListInput {
    const rawStatus = coerceOptionalString(input.status, "status");
    const rawKind = coerceOptionalString(input.kind, "kind");
    if (rawStatus && !isTaskStatus(rawStatus)) {
      throw new Error("status must be a valid task status.");
    }
    if (rawKind && !isTaskKind(rawKind)) {
      throw new Error("kind must be user_request or subagent.");
    }

    return {
      status: rawStatus && isTaskStatus(rawStatus) ? rawStatus : undefined,
      kind: rawKind && isTaskKind(rawKind) ? rawKind : undefined,
      limit: coerceOptionalInteger(input.limit, "limit")
    };
  },
  getInputSummary(input) {
    return [input.kind, input.status, input.limit ? `limit=${input.limit}` : null].filter(Boolean).join(" ");
  },
  getStepTitle() {
    return "List tasks";
  },
  async execute(input, context) {
    if (!context.listTasks) {
      throw new Error("Task listing is not available in this runtime.");
    }

    const tasks = context.listTasks({
      workspaceRoot: context.workspaceId ?? context.workspaceRoot,
      visibleOnly: true
    })
      .filter((task) => !input.status || task.status === input.status)
      .filter((task) => !input.kind || task.kind === input.kind)
      .sort((left, right) => {
        const statusDelta = TASK_STATUS_ORDER[left.status] - TASK_STATUS_ORDER[right.status];
        if (statusDelta !== 0) {
          return statusDelta;
        }
        return right.updatedAt.localeCompare(left.updatedAt);
      })
      .slice(0, input.limit ?? 20);

    const rawOutputText = tasks.length === 0
      ? "No visible tasks found."
      : tasks.map((task, index) => [
          `#${index + 1} ${task.title}`,
          `task_id: ${task.id}`,
          `status: ${task.status}`,
          task.plan.length > 0 ? `steps: ${task.plan.length}` : null,
          `kind: ${task.kind}`,
          task.parentTaskId ? `parent_task_id: ${task.parentTaskId}` : null,
          task.childSessionId ? `child_session_id: ${task.childSessionId}` : null,
          task.latestSummary ? `summary: ${task.latestSummary}` : null,
          task.errorText ? `error: ${task.errorText}` : null,
          task.resolution?.outcome ? `outcome: ${task.resolution.outcome}` : null,
          task.resolution?.verification.length
            ? `verification: ${task.resolution.verification.length}`
            : null
        ].filter(Boolean).join("\n")).join("\n\n");

    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText),
      mimeType: "application/json",
      artifactKind: "task" as const,
      llmContent: {
        tasks
      }
    };
  }
});
