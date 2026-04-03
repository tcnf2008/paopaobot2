import fs from "node:fs";
import path from "node:path";
import type { SessionSnapshot, WorkspaceSnapshot } from "@paopao/shared";

type SessionStoreOptions = {
  dataRoot: string;
  createId: (prefix: string) => string;
  nowIso: () => string;
  workspaceIdFromRoot: (rootPath: string) => string;
};

type SessionUpdate = {
  title?: string;
  status?: SessionSnapshot["status"];
  parentSessionId?: string | null;
  lastMessageAt?: string | null;
};

type WorkspaceState = {
  workspace: WorkspaceSnapshot;
  currentSessionId: string | null;
};

export class SessionStore {
  constructor(private readonly options: SessionStoreOptions) {}

  private getWorkspaceDir(rootPath: string): string {
    return path.join(
      this.options.dataRoot,
      "workspaces",
      this.options.workspaceIdFromRoot(rootPath)
    );
  }

  private getWorkspaceStatePath(rootPath: string): string {
    return path.join(this.getWorkspaceDir(rootPath), "workspace.json");
  }

  private getSessionsDir(rootPath: string): string {
    return path.join(this.getWorkspaceDir(rootPath), "sessions");
  }

  private getSessionPath(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionsDir(rootPath), `${sessionId}.json`);
  }

  private readWorkspaceState(rootPath: string): WorkspaceState | null {
    const statePath = this.getWorkspaceStatePath(rootPath);
    if (!fs.existsSync(statePath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(statePath, "utf8")) as WorkspaceState;
  }

  private writeWorkspaceState(rootPath: string, state: WorkspaceState): void {
    const workspaceDir = this.getWorkspaceDir(rootPath);
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(this.getSessionsDir(rootPath), { recursive: true });
    fs.writeFileSync(this.getWorkspaceStatePath(rootPath), JSON.stringify(state, null, 2));
  }

  private writeSession(rootPath: string, session: SessionSnapshot): void {
    fs.mkdirSync(this.getSessionsDir(rootPath), { recursive: true });
    fs.writeFileSync(this.getSessionPath(rootPath, session.id), JSON.stringify(session, null, 2));
  }

  private readSession(rootPath: string, sessionId: string): SessionSnapshot | null {
    const sessionPath = this.getSessionPath(rootPath, sessionId);
    if (!fs.existsSync(sessionPath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(sessionPath, "utf8")) as SessionSnapshot;
  }

  upsertWorkspace(rootPath: string): WorkspaceSnapshot {
    const now = this.options.nowIso();
    const existingState = this.readWorkspaceState(rootPath);
    const workspace: WorkspaceSnapshot = existingState
      ? {
          ...existingState.workspace,
          name: path.basename(rootPath),
          rootPath,
          lastOpenedAt: now
        }
      : {
          id: this.options.workspaceIdFromRoot(rootPath),
          name: path.basename(rootPath),
          rootPath,
          lastOpenedAt: now
        };

    this.writeWorkspaceState(rootPath, {
      workspace,
      currentSessionId: existingState?.currentSessionId ?? null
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

    const session = this.createSession(workspace);
    this.writeWorkspaceState(workspace.rootPath, {
      workspace,
      currentSessionId: session.id
    });
    return session;
  }

  createSession(workspace: WorkspaceSnapshot, parentSessionId: string | null = null): SessionSnapshot {
    const now = this.options.nowIso();
    const session: SessionSnapshot = {
      id: this.options.createId("session"),
      workspaceId: workspace.id,
      title: workspace.name,
      status: "idle",
      parentSessionId,
      lastMessageAt: null,
      createdAt: now,
      updatedAt: now
    };

    this.writeSession(workspace.rootPath, session);
    this.writeWorkspaceState(workspace.rootPath, {
      workspace,
      currentSessionId: session.id
    });
    return session;
  }

  getSession(rootPath: string, sessionId: string): SessionSnapshot | null {
    return this.readSession(rootPath, sessionId);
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
      lastMessageAt:
        update.lastMessageAt === undefined ? current.lastMessageAt : update.lastMessageAt,
      updatedAt: this.options.nowIso()
    };

    this.writeSession(rootPath, next);
    const workspaceState = this.readWorkspaceState(rootPath);
    if (workspaceState) {
      this.writeWorkspaceState(rootPath, {
        workspace: workspaceState.workspace,
        currentSessionId: next.id
      });
    }

    return next;
  }
}
