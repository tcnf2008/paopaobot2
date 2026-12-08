import type {
  TaskPlanStepSnapshot,
  TaskResolutionSnapshot,
  TaskSnapshot,
  TaskVerificationKind,
  TaskVerificationStatus
} from "@paopao/shared";
import { buildTool } from "../buildTool.ts";
import {
  coerceOptionalBoolean,
  coerceOptionalString,
  coerceRequiredString
} from "../common.ts";

type TaskUpdateInput = {
  task_id: string;
  title?: string;
  status?: TaskSnapshot["status"];
  steps?: TaskPlanStepSnapshot[];
  latest_summary?: string;
  error_text?: string;
  resolution?: TaskResolutionSnapshot;
};

function isTaskStatus(value: string): value is TaskSnapshot["status"] {
  return ["pending", "running", "completed", "failed", "blocked"].includes(value);
}

function isTaskStepStatus(value: string): value is TaskPlanStepSnapshot["status"] {
  return ["pending", "running", "completed", "failed", "blocked"].includes(value);
}

function isTaskVerificationKind(value: string): value is TaskVerificationKind {
  return ["command", "browser", "web", "subagent", "manual"].includes(value);
}

function isTaskVerificationStatus(value: string): value is TaskVerificationStatus {
  return ["passed", "failed", "not_run"].includes(value);
}

function normalizeStringArray(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array.`);
  }

  return value.map((item, index) => coerceRequiredString(item, `${fieldName}[${index}]`));
}

function normalizeSteps(value: unknown): TaskPlanStepSnapshot[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("steps must be an array.");
  }
  const now = new Date().toISOString();
  return value.map((step, index) => {
    if (!step || typeof step !== "object") {
      throw new Error(`steps[${index}] must be an object.`);
    }
    const record = step as Record<string, unknown>;
    const rawStatus = coerceOptionalString(record.status, `steps[${index}].status`);
    if (rawStatus && !isTaskStepStatus(rawStatus)) {
      throw new Error(`steps[${index}].status must be a valid task step status.`);
    }
    const acceptanceCriteria = Array.isArray(record.acceptance_criteria)
      ? record.acceptance_criteria.map((item, itemIndex) =>
          coerceRequiredString(item, `steps[${index}].acceptance_criteria[${itemIndex}]`)
        )
      : [];
    return {
      id: coerceOptionalString(record.id, `steps[${index}].id`) ?? `step_${index + 1}`,
      title: coerceRequiredString(record.title, `steps[${index}].title`),
      description: coerceOptionalString(record.description, `steps[${index}].description`) ?? null,
      status: (rawStatus ?? "pending") as TaskPlanStepSnapshot["status"],
      acceptanceCriteria,
      notes: coerceOptionalString(record.notes, `steps[${index}].notes`) ?? null,
      updatedAt: now
    };
  });
}

function normalizeResolution(value: unknown): TaskResolutionSnapshot | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("resolution must be an object.");
  }

  const record = value as Record<string, unknown>;
  const verification = record.verification === undefined
    ? []
    : normalizeVerification(record.verification);

  return {
    outcome: coerceRequiredString(record.outcome, "resolution.outcome"),
    changedFiles:
      record.changed_files === undefined
        ? []
        : normalizeStringArray(record.changed_files, "resolution.changed_files"),
    verification,
    risks:
      record.risks === undefined ? [] : normalizeStringArray(record.risks, "resolution.risks"),
    requiresUserAction:
      coerceOptionalBoolean(record.requires_user_action, "resolution.requires_user_action") ?? false
  };
}

function normalizeVerification(value: unknown): TaskResolutionSnapshot["verification"] {
  if (!Array.isArray(value)) {
    throw new Error("resolution.verification must be an array.");
  }

  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`resolution.verification[${index}] must be an object.`);
    }

    const record = item as Record<string, unknown>;
    const kind = coerceRequiredString(record.kind, `resolution.verification[${index}].kind`);
    if (!isTaskVerificationKind(kind)) {
      throw new Error(`resolution.verification[${index}].kind must be a valid verification kind.`);
    }

    const status = coerceRequiredString(record.status, `resolution.verification[${index}].status`);
    if (!isTaskVerificationStatus(status)) {
      throw new Error(`resolution.verification[${index}].status must be a valid verification status.`);
    }

    return {
      kind,
      label: coerceRequiredString(record.label, `resolution.verification[${index}].label`),
      status,
      summary: coerceRequiredString(record.summary, `resolution.verification[${index}].summary`),
      command:
        coerceOptionalString(record.command, `resolution.verification[${index}].command`) ?? null
    };
  });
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
        enum: ["pending", "running", "completed", "failed", "blocked"],
        description: "可选；新的 task 状态。"
      },
      steps: {
        type: "array",
        description: "可选；更新后的完整计划步骤列表。由 agent 显式维护。",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "步骤 id；更新已有步骤时保持稳定。" },
            title: { type: "string", description: "步骤标题。" },
            description: { type: "string", description: "可选；步骤说明。" },
            status: {
              type: "string",
              enum: ["pending", "running", "completed", "failed", "blocked"],
              description: "步骤状态。"
            },
            notes: { type: "string", description: "可选；步骤备注。" },
            acceptance_criteria: {
              type: "array",
              items: { type: "string" },
              description: "可选；该步骤的验收要点。"
            }
          },
          required: ["title"]
        }
      },
      latest_summary: {
        type: "string",
        description: "可选；简短进展或结果摘要。"
      },
      error_text: {
        type: "string",
        description: "可选；失败或阻塞原因。"
      },
      resolution: {
        type: "object",
        description: "可选；当任务已经形成明确结果时，记录 outcome、验证证据、风险和后续动作。",
        additionalProperties: false,
        properties: {
          outcome: {
            type: "string",
            description: "简洁描述当前任务已经产出的结果。完成、失败或部分完成时都可以填写。"
          },
          changed_files: {
            type: "array",
            description: "可选；这次任务涉及的关键文件路径。",
            items: {
              type: "string"
            }
          },
          verification: {
            type: "array",
            description: "可选；真实执行过的验证证据。没有执行验证时也可以留空，或用 status=not_run 并说明原因。",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                kind: {
                  type: "string",
                  enum: ["command", "browser", "web", "subagent", "manual"],
                  description: "验证方式。"
                },
                label: {
                  type: "string",
                  description: "验证项标题，例如“pnpm typecheck”或“登录页手工检查”。"
                },
                status: {
                  type: "string",
                  enum: ["passed", "failed", "not_run"],
                  description: "验证结果。"
                },
                summary: {
                  type: "string",
                  description: "验证观察结果或未执行原因。"
                },
                command: {
                  type: "string",
                  description: "可选；如果是命令验证，填写实际命令。"
                }
              },
              required: ["kind", "label", "status", "summary"]
            }
          },
          risks: {
            type: "array",
            description: "可选；当前剩余风险、缺口或未覆盖项。",
            items: {
              type: "string"
            }
          },
          requires_user_action: {
            type: "boolean",
            description: "可选；是否还需要用户补信息、确认或接力动作。"
          }
        },
        required: ["outcome"]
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
      steps: normalizeSteps(input.steps),
      latest_summary: coerceOptionalString(input.latest_summary, "latest_summary"),
      error_text: coerceOptionalString(input.error_text, "error_text"),
      resolution: normalizeResolution(input.resolution)
    };
  },
  validateInput(input, context) {
    if (
      input.title === undefined
      && input.status === undefined
      && input.steps === undefined
      && input.latest_summary === undefined
      && input.error_text === undefined
      && input.resolution === undefined
    ) {
      return {
        result: false,
        message: "TaskUpdate requires at least one field to update besides task_id."
      };
    }

    if (input.status === "completed") {
      const existing = context.taskStore?.getTask(
        context.workspaceId ?? context.workspaceRoot,
        input.task_id
      );
      const effectivePlan = input.steps
        ? input.steps.map((step) => ({ status: step.status }))
        : existing?.plan ?? [];
      const unfinishedStep = effectivePlan.find(
        (step) => step.status === "pending" || step.status === "running" || step.status === "failed"
      );
      if (unfinishedStep) {
        return {
          result: false,
          code: "task_completion_blocked_unfinished_steps",
          message:
            "Cannot mark task as completed while plan steps remain pending, in_progress, or failed. Update all steps to completed/skipped or mark the task as blocked/failed."
        };
      }

      const effectiveVerification = input.resolution?.verification ?? existing?.resolution?.verification ?? [];
      const failedVerification = effectiveVerification.find((item) => item.status === "failed");
      if (failedVerification) {
        return {
          result: false,
          code: "task_completion_blocked_failed_verification",
          message:
            `Cannot mark task as completed while verification "${failedVerification.label}" has status "failed". Fix the failure and re-verify first.`
        };
      }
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
      workspaceRoot: context.workspaceId ?? context.workspaceRoot,
      taskId: input.task_id,
      title: input.title,
      status: input.status,
      plan: input.steps,
      latestSummary: input.latest_summary,
      errorText: input.error_text,
      resolution: input.resolution
    });
    const rawOutputText = [
      `Updated task ${task.id}.`,
      `title: ${task.title}`,
      `status: ${task.status}`,
      task.plan.length > 0 ? `steps: ${task.plan.length}` : null,
      task.latestSummary ? `summary: ${task.latestSummary}` : null,
      task.errorText ? `error: ${task.errorText}` : null,
      task.resolution?.outcome ? `outcome: ${task.resolution.outcome}` : null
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
