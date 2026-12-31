import type { TaskPlanStepSnapshot } from "@paopao/shared";
import { buildTool } from "../buildTool.ts";

type UpdatePlanInput = {
  explanation?: string;
  plan: { step: string; status: "pending" | "in_progress" | "completed" }[];
};

export const UpdatePlanTool = buildTool<"UpdatePlan", UpdatePlanInput>({
  name: "UpdatePlan",
  description: "展示当前轮的完整执行计划。每次发送全部步骤，最多一项 in_progress。可附简短进展说明。",
  isReadOnly: true,
  isConcurrencySafe: false,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["plan"],
    properties: {
      explanation: { type: "string" },
      plan: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["step", "status"],
          properties: {
            step: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] }
          }
        }
      }
    }
  },
  parseCommand: () => null,
  getStepTitle: () => "更新执行计划",
  getInputSummary: () => "更新执行计划",
  async execute(input, { session, promptId, taskStore, onTaskUpdated }) {
    if (session?.kind !== "primary" || !promptId || !taskStore) {
      throw new Error("仅主会话可更新计划");
    }
    const now = new Date().toISOString();
    const plan = input.plan.map(({ step, status }, index): TaskPlanStepSnapshot => ({
      id: `step_${index + 1}`,
      title: step,
      status: status === "in_progress" ? "running" : status,
      description: null,
      acceptanceCriteria: [],
      notes: null,
      updatedAt: now
    }));
    const { workspaceId, id: sessionId } = session;
    const current = taskStore.getPlan(workspaceId, sessionId, promptId);
    const goal = session.latestUserPrompt ?? session.title;
    const update = {
      plan,
      latestSummary: input.explanation ?? null,
      status: plan.every(step => step.status === "completed") ? "completed" as const : "running" as const
    };
    const task = current
      ? taskStore.updateTask(workspaceId, current.id, update)
      : taskStore.createTask(workspaceId, {
          ...update, workspaceId, sessionId, planPromptId: promptId,
          kind: "user_request", title: goal.slice(0, 70), input: goal
        });
    onTaskUpdated?.(workspaceId, task);
    return { rawOutputText: "Plan updated", preview: "已更新计划", llmContent: { message: "Plan updated" },
      mimeType: "text/plain", artifactKind: "task" };
  }
});
