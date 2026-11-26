import { buildTool } from "../buildTool.ts";
import { coerceRequiredString } from "../common.ts";

type TaskReadInput = {
  task_id: string;
};

export const TaskReadTool = buildTool({
  name: "TaskRead",
  description: `读取一条持久 task 的完整细节。

用法：
- 在开始处理某个显式 task 前，用它确认最新要求和当前状态。
- 在调用 TaskUpdate 前，用它避免基于陈旧状态更新 task。
- 对 subagent task，它还会返回 handoff 元数据和后台会话线索。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      task_id: {
        type: "string",
        description: "要查看的 task id。"
      }
    },
    required: ["task_id"]
  },
  maxResultSizeChars: 12_000,
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input): TaskReadInput {
    return {
      task_id: coerceRequiredString(input.task_id, "task_id")
    };
  },
  getInputSummary(input) {
    return input.task_id;
  },
  getStepTitle(input) {
    return `Read task ${input.task_id}`;
  },
  async execute(input, context) {
    if (!context.taskStore) {
      throw new Error("Task store is not available in this runtime.");
    }
    const workspaceRef = context.workspaceId ?? context.workspaceRoot;
    const task = context.taskStore.getTask(workspaceRef, input.task_id);
    if (!task) {
      throw new Error(`Task not found: ${input.task_id}`);
    }
    const subagentMetadata = task.childSessionId && context.subagentStore
      ? context.subagentStore.readMetadata(workspaceRef, task.sessionId, task.childSessionId)
      : null;
    const rawOutputText = [
      `# ${task.title}`,
      `task_id: ${task.id}`,
      `status: ${task.status}`,
      `kind: ${task.kind}`,
      "",
      "## Input",
      task.input,
      task.childSessionId ? `child_session_id: ${task.childSessionId}` : null,
      task.latestSummary ? `summary: ${task.latestSummary}` : null,
      task.errorText ? `error: ${task.errorText}` : null,
      task.plan.length > 0 ? "" : null,
      task.plan.length > 0 ? "## Plan" : null,
      task.plan.length > 0
        ? task.plan
            .map((step, index) =>
              `${index + 1}. [${step.status}] ${step.title}${step.notes ? ` - ${step.notes}` : ""}`
            )
            .join("\n")
        : null,
      task.resolution ? "" : null,
      task.resolution ? "## Resolution" : null,
      task.resolution ? `outcome: ${task.resolution.outcome}` : null,
      task.resolution?.changedFiles.length
        ? `changed_files: ${task.resolution.changedFiles.join(", ")}`
        : null,
      task.resolution?.verification.length
        ? "verification:\n" +
          task.resolution.verification
            .map((item) =>
              [
                `- [${item.status}] ${item.label}`,
                item.command ? `  command: ${item.command}` : null,
                `  summary: ${item.summary}`
              ]
                .filter(Boolean)
                .join("\n")
            )
            .join("\n")
        : null,
      task.resolution?.risks.length
        ? `risks: ${task.resolution.risks.join(" | ")}`
        : null,
      task.resolution?.requiresUserAction ? "requires_user_action: true" : null,
      subagentMetadata?.handoff ? "" : null,
      subagentMetadata?.handoff ? "## Subagent Handoff" : null,
      subagentMetadata?.handoff ? JSON.stringify(subagentMetadata.handoff, null, 2) : null
    ].filter(Boolean).join("\n");

    return {
      rawOutputText,
      preview: rawOutputText.slice(0, 2_000),
      mimeType: "application/json",
      artifactKind: "task" as const,
      llmContent: {
        task,
        subagent_metadata: subagentMetadata,
        handoff: subagentMetadata?.handoff ?? null
      }
    };
  }
});
