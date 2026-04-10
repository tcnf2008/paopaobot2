import { buildTool } from "../buildTool.ts";
import { coerceOptionalString, coerceRequiredString } from "../common.ts";

type TaskCreateInput = {
  title: string;
  input: string;
  parent_task_id?: string;
};

export const TaskCreateTool = buildTool({
  name: "TaskCreate",
  description: `创建一条显式 task，用于任务拆解、协作、后续跟踪或手动规划。

用法：
- 当任务需要被拆成显式工作项时，使用 TaskCreate。
- 不要为每个普通回复都创建 task；只有在需要持续跟踪、委派、阻塞管理或展示任务板时才创建。
- 创建出来的 task 属于显式规划层，不会自动变成主 loop 的状态机。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      title: {
        type: "string",
        description: "task 的简短标题。"
      },
      input: {
        type: "string",
        description: "task 的目标、范围或要交付的内容。"
      },
      parent_task_id: {
        type: "string",
        description: "可选；如果这是某个 task 的子任务，填入父 task id。"
      }
    },
    required: ["title", "input"]
  },
  maxResultSizeChars: 8_000,
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): TaskCreateInput {
    return {
      title: coerceRequiredString(input.title, "title"),
      input: coerceRequiredString(input.input, "input"),
      parent_task_id: coerceOptionalString(input.parent_task_id, "parent_task_id")
    };
  },
  getInputSummary(input) {
    return input.title;
  },
  getStepTitle(input) {
    return `Create task ${input.title}`;
  },
  async execute(input, context) {
    if (!context.createTask || !context.workspaceId || !context.sessionId) {
      throw new Error("Task creation is not available in this runtime.");
    }

    const task = context.createTask({
      workspaceRoot: context.workspaceRoot,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId,
      parentTaskId: input.parent_task_id ?? null,
      title: input.title,
      input: input.input
    });
    const rawOutputText = [
      `Created task ${task.id}.`,
      `title: ${task.title}`,
      `status: ${task.status}`,
      `input: ${task.input}`
    ].join("\n");
    return {
      rawOutputText,
      preview: rawOutputText,
      mimeType: "text/plain",
      artifactKind: "task" as const,
      llmContent: {
        task
      },
      contextModifier: {
        latestSummary: `Created task ${task.id}: ${task.title}`
      }
    };
  }
});
