import type {
  TaskKind,
  TaskPlanStepSnapshot,
  TaskPlanStepStatus
} from "@paopao/shared";

function createStepId(prefix: string, index: number): string {
  return `${prefix}_${index + 1}`;
}

function makeStep(input: {
  prefix: string;
  index: number;
  title: string;
  description?: string | null;
  acceptanceCriteria?: string[];
  status?: TaskPlanStepStatus;
  updatedAt: string;
}): TaskPlanStepSnapshot {
  return {
    id: createStepId(input.prefix, input.index),
    title: input.title,
    description: input.description ?? null,
    status: input.status ?? "pending",
    acceptanceCriteria: input.acceptanceCriteria ?? [],
    notes: null,
    updatedAt: input.updatedAt
  };
}

export function createInitialTaskPlan(input: {
  kind: TaskKind;
  title: string;
  prompt: string;
  nowIso: string;
}): TaskPlanStepSnapshot[] {
  if (input.kind !== "subagent") {
    return [];
  }

  return [
    makeStep({
      prefix: "delegated",
      index: 0,
      title: "Execute delegated work",
      description: input.prompt,
      acceptanceCriteria: ["The delegated task is completed or a concrete blocker is identified."],
      status: "running",
      updatedAt: input.nowIso
    }),
    makeStep({
      prefix: "delegated",
      index: 1,
      title: "Return a handoff summary",
      description: input.title,
      acceptanceCriteria: ["Parent agent can continue from the handoff without rereading the full transcript."],
      updatedAt: input.nowIso
    })
  ];
}
