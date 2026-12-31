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
  planPromptId?: string;
  status?: TaskStatus;
  latestSummary?: string | null;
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

  // getTask (called by updateTask) used to
  // readdirSync the whole project dir + read each candidate file, and listTasks
  // scanned every session's tasks dir on every call. Cache the full task list
  // per workspace; getTask reuses it. createTask/updateTask update the cache in
  // place; delete drops the affected entry. [] is a valid cached value, so a
  // known-set tracks resolved workspaces.
  private readonly taskListCache = new Map<string, TaskSnapshot[]>();
  private readonly taskListCacheKnown = new Set<string>();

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
    this.dropCachedTask(rootPath, task.id);
  }

  private resolveKey(workspaceRef: string): string {
    return this.options.storageLayout.resolveWorkspaceId(workspaceRef);
  }

  // Keep the cached list in sync without forcing a full re-read on the next
  // listTasks/getTask. No-op when the cache is cold (the next read will pick
  // up the fresh on-disk state).
  private setCachedTask(rootPath: string, task: TaskSnapshot): void {
    const key = this.resolveKey(rootPath);
    if (!this.taskListCacheKnown.has(key)) {
      return;
    }
    const existing = this.taskListCache.get(key) ?? [];
    const next = [...existing.filter((entry) => entry.id !== task.id), task].sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt)
    );
    this.taskListCache.set(key, next);
  }

  private dropCachedTask(rootPath: string, taskId: string): void {
    const key = this.resolveKey(rootPath);
    if (!this.taskListCacheKnown.has(key)) {
      return;
    }
    const existing = this.taskListCache.get(key) ?? [];
    if (!existing.some((entry) => entry.id === taskId)) {
      return;
    }
    this.taskListCache.set(
      key,
      existing.filter((entry) => entry.id !== taskId)
    );
  }

  createTask(rootPath: string, input: CreateTaskInput): TaskSnapshot {
    const now = this.options.nowIso();
    const task: TaskSnapshot = {
      id: this.options.createId("task"),
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      parentTaskId: input.parentTaskId ?? null,
      childSessionId: input.childSessionId ?? null,
      planPromptId: input.planPromptId,
      kind: input.kind,
      title: input.title.trim() || "Task",
      input: input.input.trim(),
      plan: input.plan ?? createInitialTaskPlan({
        kind: input.kind,
        title: input.title.trim() || "Task",
        prompt: input.input.trim(),
        nowIso: now
      }),
      latestSummary: input.latestSummary ?? null,
      status: input.status ?? "pending",
      errorText: null,
      resolution: null,
      createdAt: now,
      updatedAt: now
    };

    const taskPath = this.options.storageLayout.getTaskPath(rootPath, input.sessionId, task.id);
    this.options.storageLayout.ensureDir(taskPath);
    writeJsonAtomic(taskPath, task);
    this.setCachedTask(rootPath, task);
    return task;
  }

  getTask(rootPath: string, taskId: string): TaskSnapshot | null {
    return this.listTasks(rootPath).find((task) => task.id === taskId) ?? null;
  }

  listTasks(rootPath: string): TaskSnapshot[] {
    const key = this.resolveKey(rootPath);
    if (this.taskListCacheKnown.has(key)) {
      return this.taskListCache.get(key) ?? [];
    }

    const tasks = this.listTasksFromDisk(rootPath);
    this.taskListCacheKnown.add(key);
    this.taskListCache.set(key, tasks);
    return tasks;
  }

  private listTasksFromDisk(rootPath: string): TaskSnapshot[] {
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
    this.setCachedTask(rootPath, next);
    return next;
  }

  getPlan(rootPath: string, sessionId: string, promptId: string | null): TaskSnapshot | null {
    if (!promptId) return null;
    return this.listTasks(rootPath).find(task =>
      task.sessionId === sessionId && task.planPromptId === promptId
    ) ?? null;
  }

  deleteTruncatedPlans(rootPath: string, sessionId: string, keptPromptIds: Set<string>): void {
    for (const task of this.listTasks(rootPath)) {
      if (task.sessionId === sessionId && task.planPromptId && !keptPromptIds.has(task.planPromptId)) {
        this.deleteTaskFile(rootPath, task);
      }
    }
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
