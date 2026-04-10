import type {
  TaskKind,
  TaskPhase,
  TaskPlanStepSnapshot,
  TaskPlanStepStatus,
  TaskPlanningMode,
  TaskVerificationSnapshot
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
      status: "in_progress",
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

export function getDefaultPlanningMode(kind: TaskKind): TaskPlanningMode {
  return kind === "subagent" ? "explicit" : "implicit";
}

export function getDefaultTaskPhase(input: {
  kind: TaskKind;
  planningMode?: TaskPlanningMode;
  status?: "pending" | "running" | "completed" | "failed" | "cancelled" | "abandoned";
}): TaskPhase {
  if (input.status === "completed") {
    return "completed";
  }

  if (input.status === "failed" || input.status === "cancelled" || input.status === "abandoned") {
    return "blocked";
  }

  const planningMode = input.planningMode ?? getDefaultPlanningMode(input.kind);
  return planningMode === "explicit" ? "planning" : "executing";
}

export function createInitialVerification(): TaskVerificationSnapshot {
  return {
    status: "not_run",
    strategy: "none",
    attempts: 0,
    lastRunAt: null,
    summary: null,
    checks: []
  };
}

export function updateTaskPlanForPhase(input: {
  plan: TaskPlanStepSnapshot[];
  phase: TaskPhase;
  nowIso: string;
  note?: string | null;
}): TaskPlanStepSnapshot[] {
  if (input.plan.length === 0) {
    return input.plan;
  }

  const next = input.plan.map((step) => ({ ...step }));
  const setStep = (index: number, status: TaskPlanStepStatus, note?: string | null) => {
    const target = next[index];
    if (!target) {
      return;
    }
    target.status = status;
    target.updatedAt = input.nowIso;
    if (note !== undefined) {
      target.notes = note;
    }
  };

  if (input.phase === "planning") {
    setStep(0, "in_progress");
    return next;
  }

  if (input.phase === "executing") {
    setStep(0, "completed");
    setStep(1, "in_progress");
    return next;
  }

  if (input.phase === "verifying") {
    setStep(0, "completed");
    setStep(1, "in_progress", input.note ?? null);
    return next;
  }

  if (input.phase === "completed") {
    setStep(0, "completed");
    setStep(1, "completed", input.note ?? null);
    return next;
  }

  if (input.phase === "blocked") {
    const current = next.findIndex((step) => step.status === "in_progress");
    setStep(current === -1 ? 0 : current, "blocked", input.note ?? null);
  }

  return next;
}
