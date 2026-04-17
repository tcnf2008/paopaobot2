import fs from "node:fs";
import type {
  AutomationScheduleSnapshot,
  AutomationRunSnapshot,
  AutomationRunStatus,
  AutomationSessionStrategy,
  AutomationSnapshot,
  AutomationStatus
} from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout } from "./storageLayout.ts";

type AutomationStoreOptions = {
  createId: (prefix: string) => string;
  nowIso: () => string;
  storageLayout: StorageLayout;
};

type CreateAutomationInput = {
  workspaceId: string;
  workspaceRoot: string;
  name: string;
  prompt: string;
  kind: AutomationSnapshot["kind"];
  schedule: AutomationScheduleSnapshot;
  status?: AutomationStatus;
  sessionStrategy?: AutomationSessionStrategy;
};

type UpdateAutomationInput = {
  name?: string;
  prompt?: string;
  status?: AutomationStatus;
  schedule?: AutomationScheduleSnapshot;
  sessionStrategy?: AutomationSessionStrategy;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
};

type CreateAutomationRunInput = {
  automationId: string;
  workspaceId: string;
  workspaceRoot: string;
  trigger: AutomationRunSnapshot["trigger"];
  sessionId?: string | null;
  taskId?: string | null;
};

type UpdateAutomationRunInput = {
  sessionId?: string | null;
  taskId?: string | null;
  status?: AutomationRunStatus;
  summary?: string | null;
  errorText?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
};

function resolveNextOccurrenceAfter(reference: Date, schedule: AutomationScheduleSnapshot): Date {
  const next = new Date(reference);
  if (schedule.preset === "hourly" || schedule.preset === "custom") {
    next.setTime(next.getTime() + schedule.intervalMinutes * 60_000);
    return next;
  }

  next.setSeconds(0, 0);
  next.setHours(schedule.hour, schedule.minute, 0, 0);

  if (schedule.preset === "daily") {
    if (next <= reference) {
      next.setDate(next.getDate() + 1);
    }
    return next;
  }

  if (schedule.preset === "weekdays") {
    if (next <= reference) {
      next.setDate(next.getDate() + 1);
    }
    while (next.getDay() === 0 || next.getDay() === 6) {
      next.setDate(next.getDate() + 1);
    }
    return next;
  }

  const daysUntilTarget = (schedule.weekday - next.getDay() + 7) % 7;
  next.setDate(next.getDate() + daysUntilTarget);
  if (daysUntilTarget === 0 && next <= reference) {
    next.setDate(next.getDate() + 7);
  }
  return next;
}

function computeNextRunAt(nowIso: string, schedule: AutomationScheduleSnapshot): string {
  return resolveNextOccurrenceAfter(new Date(nowIso), schedule).toISOString();
}

export class AutomationStore {
  constructor(private readonly options: AutomationStoreOptions) {}

  createAutomation(input: CreateAutomationInput): AutomationSnapshot {
    const now = this.options.nowIso();
    const automation: AutomationSnapshot = {
      id: this.options.createId("automation"),
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      name: input.name.trim() || "Automation",
      prompt: input.prompt.trim(),
      kind: input.kind,
      status: input.status ?? "active",
      sessionStrategy: input.sessionStrategy ?? "new_session",
      schedule: input.schedule,
      lastRunAt: null,
      nextRunAt: computeNextRunAt(now, input.schedule),
      createdAt: now,
      updatedAt: now
    };

    const filePath = this.options.storageLayout.getAutomationPath(automation.id);
    this.options.storageLayout.ensureDir(filePath);
    writeJsonAtomic(filePath, automation);
    return automation;
  }

  updateAutomation(automationId: string, update: UpdateAutomationInput): AutomationSnapshot {
    const current = this.getAutomation(automationId);
    if (!current) {
      throw new Error(`Automation not found: ${automationId}`);
    }

    const nextSchedule = update.schedule ?? current.schedule;
    const recomputedNextRunAt =
      update.schedule !== undefined && update.nextRunAt === undefined
        ? computeNextRunAt(this.options.nowIso(), nextSchedule)
        : undefined;
    const next: AutomationSnapshot = {
      ...current,
      name: update.name === undefined ? current.name : update.name.trim() || current.name,
      prompt: update.prompt === undefined ? current.prompt : update.prompt.trim() || current.prompt,
      status: update.status ?? current.status,
      sessionStrategy: update.sessionStrategy ?? current.sessionStrategy,
      schedule: nextSchedule,
      lastRunAt: update.lastRunAt === undefined ? current.lastRunAt : update.lastRunAt,
      nextRunAt:
        update.nextRunAt === undefined
          ? recomputedNextRunAt ?? current.nextRunAt
          : update.nextRunAt,
      updatedAt: this.options.nowIso()
    };
    const filePath = this.options.storageLayout.getAutomationPath(automationId);
    this.options.storageLayout.ensureDir(filePath);
    writeJsonAtomic(filePath, next);
    return next;
  }

  getAutomation(automationId: string): AutomationSnapshot | null {
    const filePath = this.options.storageLayout.getAutomationPath(automationId);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as AutomationSnapshot;
  }

  deleteAutomation(automationId: string): void {
    const filePath = this.options.storageLayout.getAutomationPath(automationId);
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
    }
    const runsDir = this.options.storageLayout.getAutomationRunsDir(automationId);
    if (fs.existsSync(runsDir)) {
      fs.rmSync(runsDir, { recursive: true, force: true });
    }
  }

  listAutomations(): AutomationSnapshot[] {
    const dir = this.options.storageLayout.getAutomationsDir();
    if (!fs.existsSync(dir)) {
      return [];
    }

    return fs
      .readdirSync(dir)
      .filter((entry) => entry.endsWith(".json"))
      .map((entry) => JSON.parse(fs.readFileSync(`${dir}/${entry}`, "utf8")) as AutomationSnapshot)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  listDueAutomations(referenceIso: string): AutomationSnapshot[] {
    return this.listAutomations().filter((automation) => {
      if (automation.status !== "active" || !automation.nextRunAt) {
        return false;
      }
      return automation.nextRunAt <= referenceIso;
    });
  }

  markAutomationRunScheduled(automationId: string, referenceIso: string): AutomationSnapshot {
    const current = this.getAutomation(automationId);
    if (!current) {
      throw new Error(`Automation not found: ${automationId}`);
    }
    return this.updateAutomation(automationId, {
      lastRunAt: referenceIso,
      nextRunAt: computeNextRunAt(referenceIso, current.schedule)
    });
  }

  createRun(input: CreateAutomationRunInput): AutomationRunSnapshot {
    const now = this.options.nowIso();
    const run: AutomationRunSnapshot = {
      id: this.options.createId("run"),
      automationId: input.automationId,
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      sessionId: input.sessionId ?? null,
      taskId: input.taskId ?? null,
      trigger: input.trigger,
      status: "pending",
      summary: null,
      errorText: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now
    };
    const filePath = this.options.storageLayout.getAutomationRunPath(run.automationId, run.id);
    this.options.storageLayout.ensureDir(filePath);
    writeJsonAtomic(filePath, run);
    return run;
  }

  updateRun(automationId: string, runId: string, update: UpdateAutomationRunInput): AutomationRunSnapshot {
    const current = this.getRun(automationId, runId);
    if (!current) {
      throw new Error(`Automation run not found: ${runId}`);
    }
    const next: AutomationRunSnapshot = {
      ...current,
      sessionId: update.sessionId === undefined ? current.sessionId : update.sessionId,
      taskId: update.taskId === undefined ? current.taskId : update.taskId,
      status: update.status ?? current.status,
      summary: update.summary === undefined ? current.summary : update.summary,
      errorText: update.errorText === undefined ? current.errorText : update.errorText,
      startedAt: update.startedAt === undefined ? current.startedAt : update.startedAt,
      completedAt: update.completedAt === undefined ? current.completedAt : update.completedAt,
      updatedAt: this.options.nowIso()
    };
    const filePath = this.options.storageLayout.getAutomationRunPath(automationId, runId);
    this.options.storageLayout.ensureDir(filePath);
    writeJsonAtomic(filePath, next);
    return next;
  }

  getRun(automationId: string, runId: string): AutomationRunSnapshot | null {
    const filePath = this.options.storageLayout.getAutomationRunPath(automationId, runId);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as AutomationRunSnapshot;
  }

  listRuns(automationId: string): AutomationRunSnapshot[] {
    const dir = this.options.storageLayout.getAutomationRunsDir(automationId);
    if (!fs.existsSync(dir)) {
      return [];
    }
    return fs
      .readdirSync(dir)
      .filter((entry) => entry.endsWith(".json"))
      .map((entry) => JSON.parse(fs.readFileSync(`${dir}/${entry}`, "utf8")) as AutomationRunSnapshot)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }
}
