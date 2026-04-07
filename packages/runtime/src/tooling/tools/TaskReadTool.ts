import { buildTool } from "../buildTool.ts";
import { coerceRequiredString } from "../common.ts";

type TaskReadInput = {
  task_id: string;
};

export const TaskReadTool = buildTool({
  name: "TaskRead",
  description: "Read a durable task, including subagent background task status and handoff metadata when available.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      task_id: {
        type: "string",
        description: "Task id to inspect."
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
      `kind: ${task.kind}`,
      task.childSessionId ? `child_session_id: ${task.childSessionId}` : null,
      task.latestSummary ? `summary: ${task.latestSummary}` : null,
      task.errorText ? `error: ${task.errorText}` : null,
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
