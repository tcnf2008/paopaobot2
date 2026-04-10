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
- 仅在复杂多步工作、多个明确交付物、需要持续跟踪、需要委派/阻塞管理，或用户明确要求显示任务板时使用。
- 不要为单个简单动作、纯问答、信息解释，或少于 3 个琐碎步骤即可完成的工作创建 task。
- 创建前应优先先看 TaskList，避免重复建相同工作项。
- 创建出来的 task 属于显式规划层，不会自动变成主 loop 的状态机。
- title 应该短、明确、可执行；input 应写清目标、范围、约束和验收线索，方便其他 agent 接手。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      title: {
        type: "string",
        description: "task 的简短标题。用可执行、面向结果的短语，例如“补齐 task prompt 测试”。"
      },
      input: {
        type: "string",
        description: "task 的目标、范围、约束和验收线索。应让其他 agent 不看完整 transcript 也能理解。"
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
      `phase: ${task.phase}`,
      `planning_mode: ${task.planningMode}`,
      task.parentTaskId ? `parent_task_id: ${task.parentTaskId}` : null,
      `input: ${task.input}`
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
        latestSummary: `Created explicit task ${task.id}: ${task.title}`
      }
    };
  }
});
