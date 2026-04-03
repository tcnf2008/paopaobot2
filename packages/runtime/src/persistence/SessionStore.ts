import fs from "node:fs";
import type {
  SessionSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout } from "./storageLayout.ts";

type SessionStoreOptions = {
  createId: (prefix: string) => string;
  nowIso: () => string;
  storageLayout: StorageLayout;
  workspaceIdFromRoot: (rootPath: string) => string;
};

type SessionUpdate = {
  title?: string;
  status?: SessionSnapshot["status"];
  parentSessionId?: string | null;
  taskId?: string | null;
  latestUserPrompt?: string | null;
  latestPromptId?: string | null;
  latestToolCallId?: string | null;
  latestToolName?: SessionSnapshot["latestToolName"];
  lastMessageAt?: string | null;
  messageCount?: number;
  compactedMessageCount?: number;
};

type WorkspaceState = {
  workspace: WorkspaceSnapshot;
  currentSessionId: string | null;
  sessionIds: string[];
};

export class SessionStore {
  constructor(private readonly options: SessionStoreOptions) {}

  private readWorkspaceState(rootPath: string): WorkspaceState | null {
    const statePath = this.options.storageLayout.resolveWorkspaceStatePath(rootPath);
    if (!statePath || !fs.existsSync(statePath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(statePath, "utf8")) as WorkspaceState;
  }

  private writeWorkspaceState(rootPath: string, state: WorkspaceState): void {
    const statePath = this.options.storageLayout.getWorkspaceStatePath(rootPath);
    this.options.storageLayout.ensureDir(statePath);
    writeJsonAtomic(statePath, state);
  }

  private writeSession(rootPath: string, session: SessionSnapshot): void {
    const sessionPath = this.options.storageLayout.getSessionStatePath(rootPath, session.id);
    this.options.storageLayout.ensureDir(sessionPath);
    writeJsonAtomic(sessionPath, session);
  }

  private readSession(rootPath: string, sessionId: string): SessionSnapshot | null {
    const sessionPath = this.options.storageLayout.resolveSessionStatePath(rootPath, sessionId);
    if (!sessionPath || !fs.existsSync(sessionPath)) {
      return null;
    }

    const parsed = JSON.parse(fs.readFileSync(sessionPath, "utf8")) as SessionSnapshot;
    return {
      ...parsed,
      latestPromptId: parsed.latestPromptId ?? null
    };
  }

  upsertWorkspace(rootPath: string): WorkspaceSnapshot {
    const now = this.options.nowIso();
    const existingState = this.readWorkspaceState(rootPath);
    const workspace: WorkspaceSnapshot = existingState
      ? {
          ...existingState.workspace,
          name: rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? rootPath,
          rootPath,
          lastOpenedAt: now
        }
      : {
          id: this.options.workspaceIdFromRoot(rootPath),
          name: rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? rootPath,
          rootPath,
          lastOpenedAt: now
        };

    this.writeWorkspaceState(rootPath, {
      workspace,
      currentSessionId: existingState?.currentSessionId ?? null,
      sessionIds: existingState?.sessionIds ?? []
    });

    return workspace;
  }

  getOrCreateLatestSession(workspace: WorkspaceSnapshot): SessionSnapshot {
    const workspaceState = this.readWorkspaceState(workspace.rootPath);
    if (workspaceState?.currentSessionId) {
      const existing = this.readSession(workspace.rootPath, workspaceState.currentSessionId);
      if (existing) {
        return existing;
      }
    }

    return this.createSession(workspace);
  }

  createSession(
    workspace: WorkspaceSnapshot,
    input: {
      title?: string;
      parentSessionId?: string | null;
      kind?: SessionSnapshot["kind"];
      taskId?: string | null;
    } = {}
  ): SessionSnapshot {
    const now = this.options.nowIso();
    const session: SessionSnapshot = {
      id: this.options.createId("session"),
      workspaceId: workspace.id,
      title: input.title?.trim() || workspace.name,
      kind: input.kind ?? "primary",
      status: "idle",
      parentSessionId: input.parentSessionId ?? null,
      taskId: input.taskId ?? null,
      latestUserPrompt: null,
      latestPromptId: null,
      latestToolCallId: null,
      latestToolName: null,
      lastMessageAt: null,
      messageCount: 0,
      compactedMessageCount: 0,
      createdAt: now,
      updatedAt: now
    };

    const workspaceState = this.readWorkspaceState(workspace.rootPath);
    this.writeSession(workspace.rootPath, session);
    this.writeWorkspaceState(workspace.rootPath, {
      workspace,
      currentSessionId: session.id,
      sessionIds: [session.id, ...(workspaceState?.sessionIds ?? []).filter((id) => id !== session.id)]
    });

    return session;
  }

  getSession(rootPath: string, sessionId: string): SessionSnapshot | null {
    return this.readSession(rootPath, sessionId);
  }

  listSessions(rootPath: string): SessionSnapshot[] {
    const workspaceState = this.readWorkspaceState(rootPath);
    if (!workspaceState) {
      return [];
    }

    return workspaceState.sessionIds
      .map((sessionId) => this.readSession(rootPath, sessionId))
      .filter((session): session is SessionSnapshot => session !== null)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  selectSession(rootPath: string, sessionId: string): SessionSnapshot {
    const workspaceState = this.readWorkspaceState(rootPath);
    const session = this.readSession(rootPath, sessionId);
    if (!workspaceState || !session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    this.writeWorkspaceState(rootPath, {
      workspace: workspaceState.workspace,
      currentSessionId: session.id,
      sessionIds: [session.id, ...workspaceState.sessionIds.filter((id) => id !== session.id)]
    });

    return session;
  }

  updateSession(rootPath: string, sessionId: string, update: SessionUpdate): SessionSnapshot {
    const current = this.readSession(rootPath, sessionId);
    if (!current) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const next: SessionSnapshot = {
      ...current,
      title: update.title ?? current.title,
      status: update.status ?? current.status,
      parentSessionId:
        update.parentSessionId === undefined ? current.parentSessionId : update.parentSessionId,
      taskId: update.taskId === undefined ? current.taskId : update.taskId,
      kind: current.kind,
      latestUserPrompt:
        update.latestUserPrompt === undefined
          ? current.latestUserPrompt
          : update.latestUserPrompt,
      latestPromptId:
        update.latestPromptId === undefined ? current.latestPromptId ?? null : update.latestPromptId,
      latestToolCallId:
        update.latestToolCallId === undefined
          ? current.latestToolCallId
          : update.latestToolCallId,
      latestToolName:
        update.latestToolName === undefined ? current.latestToolName : update.latestToolName,
      lastMessageAt:
        update.lastMessageAt === undefined ? current.lastMessageAt : update.lastMessageAt,
      messageCount: update.messageCount ?? current.messageCount,
      compactedMessageCount: update.compactedMessageCount ?? current.compactedMessageCount,
      updatedAt: this.options.nowIso()
    };

    this.writeSession(rootPath, next);
    const workspaceState = this.readWorkspaceState(rootPath);
    if (workspaceState) {
      this.writeWorkspaceState(rootPath, {
        workspace: workspaceState.workspace,
        currentSessionId: workspaceState.currentSessionId === sessionId ? sessionId : workspaceState.currentSessionId,
        sessionIds: [sessionId, ...workspaceState.sessionIds.filter((id) => id !== sessionId)]
      });
    }

    return next;
  }

  getCurrentSessionId(rootPath: string): string | null {
    return this.readWorkspaceState(rootPath)?.currentSessionId ?? null;
  }
}
