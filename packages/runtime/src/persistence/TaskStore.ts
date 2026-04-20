import fs from "node:fs";
import type {
  TaskKind,
  TaskPlanStepSnapshot,
  TaskResolutionSnapshot,
  TaskSnapshot,
  TaskStatus
} from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout } from "./storageLayout.ts";
import { createInitialTaskPlan } from "../planning/taskPlan.ts";

type TaskStoreOptions = {
  createId: (prefix: string) => string;
  nowIso: () => string;
  storageLayout: StorageLayout;
};

type CreateTaskInput = {
  workspaceId: string;
  sessionId: string;
  parentTaskId?: string | null;
  childSessionId?: string | null;
  kind: TaskKind;
  title: string;
  input: string;
  plan?: TaskPlanStepSnapshot[];
};

type UpdateTaskInput = {
  title?: string;
  childSessionId?: string | null;
  latestSummary?: string | null;
  status?: TaskStatus;
  plan?: TaskPlanStepSnapshot[];
  errorText?: string | null;
  resolution?: TaskResolutionSnapshot | null;
};

export class TaskStore {
  constructor(private readonly options: TaskStoreOptions) {}

  private normalizeTask(task: TaskSnapshot): TaskSnapshot {
    const rawStatus = (task as { status?: string }).status;
    return {
      ...task,
      status: rawStatus === "cancelled" || rawStatus === "abandoned" ? "blocked" : task.status,
      plan:
        task.plan ??
        createInitialTaskPlan({
          kind: task.kind,
          title: task.title,
          prompt: task.input,
          nowIso: task.updatedAt
        }),
      resolution: task.resolution ?? null
    };
  }

  private deleteTaskFile(rootPath: string, task: TaskSnapshot): void {
    const resolvedPath = this.options.storageLayout.resolveTaskPath(rootPath, task.sessionId, task.id);
    if (resolvedPath && fs.existsSync(resolvedPath)) {
      fs.rmSync(resolvedPath, { force: true });
    }
  }

  createTask(rootPath: string, input: CreateTaskInput): TaskSnapshot {
    const now = this.options.nowIso();
    const task: TaskSnapshot = {
      id: this.options.createId("task"),
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      parentTaskId: input.parentTaskId ?? null,
      childSessionId: input.childSessionId ?? null,
      kind: input.kind,
      title: input.title.trim() || "Task",
      input: input.input.trim(),
      plan: input.plan ?? createInitialTaskPlan({
        kind: input.kind,
        title: input.title.trim() || "Task",
        prompt: input.input.trim(),
        nowIso: now
      }),
      latestSummary: null,
      status: "pending",
      errorText: null,
      resolution: null,
      createdAt: now,
      updatedAt: now
    };

    const taskPath = this.options.storageLayout.getTaskPath(rootPath, input.sessionId, task.id);
    this.options.storageLayout.ensureDir(taskPath);
    writeJsonAtomic(taskPath, task);
    return task;
  }

  getTask(rootPath: string, taskId: string): TaskSnapshot | null {
    const projectDir = this.options.storageLayout.getProjectDir(rootPath);
    const preferredMatches = fs.existsSync(projectDir)
      ? fs
          .readdirSync(projectDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) =>
            this.options.storageLayout.resolveTaskPath(rootPath, entry.name, taskId)
          )
          .filter((candidate): candidate is string => Boolean(candidate))
      : [];
    const taskPath = preferredMatches[0] ?? this.options.storageLayout.getLegacyTaskPath(rootPath, taskId);
    if (!taskPath || !fs.existsSync(taskPath)) {
      return null;
    }

    return this.normalizeTask(JSON.parse(fs.readFileSync(taskPath, "utf8")) as TaskSnapshot);
  }

  listTasks(rootPath: string): TaskSnapshot[] {
    const tasks = new Map<string, TaskSnapshot>();
    const projectDir = this.options.storageLayout.getProjectDir(rootPath);
    if (fs.existsSync(projectDir)) {
      for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const tasksDir = this.options.storageLayout.getTasksDir(rootPath, entry.name);
        if (!fs.existsSync(tasksDir)) {
          continue;
        }
        for (const fileName of fs.readdirSync(tasksDir)) {
          if (!fileName.endsWith(".json")) {
            continue;
          }
          const task = this.normalizeTask(JSON.parse(
            fs.readFileSync(`${tasksDir}/${fileName}`, "utf8")
          ) as TaskSnapshot);
          tasks.set(task.id, task);
        }
      }
    }

    const legacyTasksDir = this.options.storageLayout.getLegacyTasksDir(rootPath);
    if (fs.existsSync(legacyTasksDir)) {
      for (const fileName of fs.readdirSync(legacyTasksDir)) {
        if (!fileName.endsWith(".json")) {
          continue;
        }
          const task = this.normalizeTask(JSON.parse(
            fs.readFileSync(`${legacyTasksDir}/${fileName}`, "utf8")
          ) as TaskSnapshot);
        if (!tasks.has(task.id)) {
          tasks.set(task.id, task);
        }
      }
    }

    return [...tasks.values()].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  updateTask(rootPath: string, taskId: string, update: UpdateTaskInput): TaskSnapshot {
    const current = this.getTask(rootPath, taskId);
    if (!current) {
      throw new Error(`Task not found: ${taskId}`);
    }

    const next: TaskSnapshot = {
      ...current,
      title: update.title === undefined ? current.title : update.title.trim() || current.title,
      childSessionId:
        update.childSessionId === undefined ? current.childSessionId : update.childSessionId,
      latestSummary:
        update.latestSummary === undefined ? current.latestSummary : update.latestSummary,
      status: update.status ?? current.status,
      plan: update.plan ?? current.plan,
      errorText: update.errorText === undefined ? current.errorText : update.errorText,
      resolution: update.resolution === undefined ? current.resolution : update.resolution,
      updatedAt: this.options.nowIso()
    };

    const taskPath = this.options.storageLayout.getTaskPath(rootPath, next.sessionId, taskId);
    this.options.storageLayout.ensureDir(taskPath);
    writeJsonAtomic(taskPath, next);
    return next;
  }

  deleteTasksForSession(rootPath: string, sessionId: string): void {
    const tasks = this.listTasks(rootPath);
    for (const task of tasks) {
      if (task.sessionId === sessionId) {
        this.deleteTaskFile(rootPath, task);
        continue;
      }

      if (task.childSessionId === sessionId) {
        this.updateTask(rootPath, task.id, {
          childSessionId: null
        });
      }
    }
  }
}
