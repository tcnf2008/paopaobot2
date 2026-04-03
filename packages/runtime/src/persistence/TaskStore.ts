import fs from "node:fs";
import path from "node:path";
import type {
  TaskKind,
  TaskSnapshot,
  TaskStatus
} from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";

type TaskStoreOptions = {
  dataRoot: string;
  createId: (prefix: string) => string;
  nowIso: () => string;
  workspaceIdFromRoot: (rootPath: string) => string;
};

type CreateTaskInput = {
  workspaceId: string;
  sessionId: string;
  parentTaskId?: string | null;
  childSessionId?: string | null;
  kind: TaskKind;
  title: string;
  input: string;
};

type UpdateTaskInput = {
  childSessionId?: string | null;
  latestSummary?: string | null;
  status?: TaskStatus;
  errorText?: string | null;
};

export class TaskStore {
  constructor(private readonly options: TaskStoreOptions) {}

  private getWorkspaceDir(rootPath: string): string {
    return path.join(
      this.options.dataRoot,
      "workspaces",
      this.options.workspaceIdFromRoot(rootPath)
    );
  }

  private getTasksDir(rootPath: string): string {
    return path.join(this.getWorkspaceDir(rootPath), "tasks");
  }

  private getTaskPath(rootPath: string, taskId: string): string {
    return path.join(this.getTasksDir(rootPath), `${taskId}.json`);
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
      latestSummary: null,
      status: "pending",
      errorText: null,
      createdAt: now,
      updatedAt: now
    };

    writeJsonAtomic(this.getTaskPath(rootPath, task.id), task);
    return task;
  }

  getTask(rootPath: string, taskId: string): TaskSnapshot | null {
    const taskPath = this.getTaskPath(rootPath, taskId);
    if (!fs.existsSync(taskPath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(taskPath, "utf8")) as TaskSnapshot;
  }

  listTasks(rootPath: string): TaskSnapshot[] {
    const tasksDir = this.getTasksDir(rootPath);
    if (!fs.existsSync(tasksDir)) {
      return [];
    }

    return fs
      .readdirSync(tasksDir)
      .filter((fileName) => fileName.endsWith(".json"))
      .map((fileName) => JSON.parse(fs.readFileSync(path.join(tasksDir, fileName), "utf8")) as TaskSnapshot)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  updateTask(rootPath: string, taskId: string, update: UpdateTaskInput): TaskSnapshot {
    const current = this.getTask(rootPath, taskId);
    if (!current) {
      throw new Error(`Task not found: ${taskId}`);
    }

    const next: TaskSnapshot = {
      ...current,
      childSessionId:
        update.childSessionId === undefined ? current.childSessionId : update.childSessionId,
      latestSummary:
        update.latestSummary === undefined ? current.latestSummary : update.latestSummary,
      status: update.status ?? current.status,
      errorText: update.errorText === undefined ? current.errorText : update.errorText,
      updatedAt: this.options.nowIso()
    };

    writeJsonAtomic(this.getTaskPath(rootPath, taskId), next);
    return next;
  }
}
