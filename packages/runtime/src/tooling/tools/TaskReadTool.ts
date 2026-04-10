import { buildTool } from "../buildTool.ts";
import { coerceRequiredString } from "../common.ts";

type TaskReadInput = {
  task_id: string;
};

export const TaskReadTool = buildTool({
  name: "TaskRead",
  description: "读取一条持久 task；如果可用，还会包含 subagent 后台任务状态和 handoff 元数据。",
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
    const task = context.taskStore.getTask(context.workspaceRoot, input.task_id);
    if (!task) {
      throw new Error(`Task not found: ${input.task_id}`);
    }
    const subagentMetadata = task.childSessionId && context.subagentStore
      ? context.subagentStore.readMetadata(context.workspaceRoot, task.sessionId, task.childSessionId)
      : null;
    const rawOutputText = [
      `# ${task.title}`,
      `task_id: ${task.id}`,
      `status: ${task.status}`,
      `phase: ${task.phase}`,
      `planning_mode: ${task.planningMode}`,
      `kind: ${task.kind}`,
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
      task.verification.summary ? "" : null,
      task.verification.summary ? "## Verification" : null,
      task.verification.summary
        ? [
            `status: ${task.verification.status}`,
            `attempts: ${task.verification.attempts}`,
            task.verification.summary
          ].join("\n")
        : null,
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
