import type {
  TaskKind,
  TaskPhase,
  TaskPlanStepSnapshot,
  TaskPlanStepStatus,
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
  const prefix = input.kind === "subagent" ? "delegated" : "task";

  if (input.kind === "subagent") {
    return [
      makeStep({
        prefix,
        index: 0,
        title: "Understand delegated scope",
        description: "Restate the delegated objective and constraints before acting.",
        acceptanceCriteria: ["Delegated task scope is clear."],
        status: "in_progress",
        updatedAt: input.nowIso
      }),
      makeStep({
        prefix,
        index: 1,
        title: "Execute delegated work",
        description: input.prompt,
        acceptanceCriteria: ["The delegated task is completed or a concrete blocker is identified."],
        updatedAt: input.nowIso
      }),
      makeStep({
        prefix,
        index: 2,
        title: "Return a handoff summary",
        description: "Summarize findings, changes, verification, and residual risks.",
        acceptanceCriteria: ["Parent agent can continue from the handoff without rereading the full transcript."],
        updatedAt: input.nowIso
      })
    ];
  }

  return [
    makeStep({
      prefix,
      index: 0,
      title: "Clarify the task",
      description: input.title,
      acceptanceCriteria: ["The user goal and constraints are understood."],
      status: "in_progress",
      updatedAt: input.nowIso
    }),
    makeStep({
      prefix,
      index: 1,
      title: "Execute the task",
      description: input.prompt,
      acceptanceCriteria: ["Required changes or outputs are produced."],
      updatedAt: input.nowIso
    }),
    makeStep({
      prefix,
      index: 2,
      title: "Verify the result",
      description: "Run checks or collect evidence that the task is complete.",
      acceptanceCriteria: ["Verification evidence is recorded or an explicit verification gap is reported."],
      updatedAt: input.nowIso
    })
  ];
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
    setStep(1, "completed");
    setStep(2, "in_progress", input.note ?? null);
    return next;
  }

  if (input.phase === "completed") {
    setStep(0, "completed");
    setStep(1, "completed");
    setStep(2, "completed", input.note ?? null);
    return next;
  }

  if (input.phase === "blocked") {
    const current = next.findIndex((step) => step.status === "in_progress");
    setStep(current === -1 ? 1 : current, "blocked", input.note ?? null);
  }

  return next;
}
