import fs from "node:fs";
import path from "node:path";
import type {
  SessionSnapshot,
  SessionContextUsageSnapshot,
  SessionOrigin,
  WorkspaceSnapshot
} from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout } from "./storageLayout.ts";
import { TranscriptStore } from "./TranscriptStore.ts";

type SessionStoreOptions = {
  createId: (prefix: string) => string;
  nowIso: () => string;
  storageLayout: StorageLayout;
  transcriptStore: TranscriptStore;
  workspaceIdFromRoot: (rootPath: string) => string;
};

type SessionUpdate = {
  title?: string;
  titleSource?: SessionSnapshot["titleSource"];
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
  contextUsage?: SessionContextUsageSnapshot | null;
};

type WorkspaceState = {
  workspace: WorkspaceSnapshot;
  currentSessionId: string | null;
  sessionIds: string[];
};

export class SessionStore {
  constructor(private readonly options: SessionStoreOptions) {}

  static readonly DEFAULT_SESSION_TITLE = "新会话";

  // hydrateSession (read path) is called multiple times per agent turn and on
  // every updateSession. The session-state JSON and workspace-state JSON were
  // re-read + re-parsed each call. Cache the parsed results; the only in-
  // process mutation paths are writeSession / writeWorkspaceState (and
  // deleteSession), which refresh or drop the cache. null is a valid cached
  // value, so *Known sets track resolved keys.
  private readonly sessionCache = new Map<string, SessionSnapshot | null>();
  private readonly sessionCacheKnown = new Set<string>();
  private readonly workspaceStateCache = new Map<string, WorkspaceState | null>();
  private readonly workspaceStateCacheKnown = new Set<string>();

  private sessionCacheKey(rootPath: string, sessionId: string): string {
    return `${rootPath} ${sessionId}`;
  }

  private readWorkspaceStateFile(statePath: string): WorkspaceState | null {
    if (!fs.existsSync(statePath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(statePath, "utf8")) as WorkspaceState;
  }

  private readWorkspaceState(rootPath: string): WorkspaceState | null {
    if (this.workspaceStateCacheKnown.has(rootPath)) {
      return this.workspaceStateCache.get(rootPath) ?? null;
    }
    const statePath = this.options.storageLayout.resolveWorkspaceStatePath(rootPath);
    const state = statePath ? this.readWorkspaceStateFile(statePath) : null;
    this.workspaceStateCacheKnown.add(rootPath);
    this.workspaceStateCache.set(rootPath, state);
    return state;
  }

  private writeWorkspaceState(rootPath: string, state: WorkspaceState): void {
    const statePath = this.options.storageLayout.getWorkspaceStatePath(rootPath);
    this.options.storageLayout.ensureDir(statePath);
    writeJsonAtomic(statePath, state);
    this.workspaceStateCacheKnown.add(rootPath);
    this.workspaceStateCache.set(rootPath, state);
  }

  private writeSession(rootPath: string, session: SessionSnapshot): void {
    const sessionPath = this.options.storageLayout.getSessionStatePath(rootPath, session.id);
    this.options.storageLayout.ensureDir(sessionPath);
    writeJsonAtomic(sessionPath, session);
    const key = this.sessionCacheKey(rootPath, session.id);
    this.sessionCacheKnown.add(key);
    this.sessionCache.set(key, session);
  }

  private readSession(rootPath: string, sessionId: string): SessionSnapshot | null {
    const key = this.sessionCacheKey(rootPath, sessionId);
    if (this.sessionCacheKnown.has(key)) {
      return this.sessionCache.get(key) ?? null;
    }

    const session = this.readSessionFromDisk(rootPath, sessionId);
    this.sessionCacheKnown.add(key);
    this.sessionCache.set(key, session);
    return session;
  }

  private readSessionFromDisk(rootPath: string, sessionId: string): SessionSnapshot | null {
    const sessionPath = this.options.storageLayout.resolveSessionStatePath(rootPath, sessionId);
    if (!sessionPath || !fs.existsSync(sessionPath)) {
      return null;
    }

    const parsed = JSON.parse(fs.readFileSync(sessionPath, "utf8")) as SessionSnapshot;
    return {
      ...parsed,
      titleSource: parsed.titleSource ?? "default",
      sessionOrigin: parsed.sessionOrigin ?? "user",
      latestPromptId: parsed.latestPromptId ?? null,
      contextUsage: parsed.contextUsage ?? null
    };
  }

  private invalidateSessionCache(rootPath: string, sessionId: string): void {
    const key = this.sessionCacheKey(rootPath, sessionId);
    this.sessionCacheKnown.delete(key);
    this.sessionCache.delete(key);
  }

  private deriveSessionFromTranscript(
    rootPath: string,
    sessionId: string
  ): SessionSnapshot | null {
    const recovery = this.options.transcriptStore.getRecoverySnapshot(rootPath, sessionId);
    if (!recovery) {
      return null;
    }

    const locator = this.options.storageLayout.findTranscriptLocator(rootPath, sessionId);
    const workspaceId = this.options.workspaceIdFromRoot(rootPath);
    return {
      id: sessionId,
      workspaceId,
      title: recovery.title ?? SessionStore.DEFAULT_SESSION_TITLE,
      titleSource: recovery.title ? "auto" : "default",
      kind: recovery.kind,
      sessionOrigin: "user",
      status: recovery.status,
      parentSessionId: locator?.parentSessionId ?? null,
      taskId: recovery.taskId,
      latestUserPrompt: recovery.latestUserPrompt,
      latestPromptId: recovery.latestPromptId,
      latestToolCallId: recovery.latestToolCallId,
      latestToolName: recovery.latestToolName,
      lastMessageAt: recovery.lastMessageAt,
      messageCount: recovery.messageCount,
      compactedMessageCount: 0,
      contextUsage: null,
      createdAt: recovery.updatedAt,
      updatedAt: recovery.updatedAt
    };
  }

  private hydrateSession(rootPath: string, sessionId: string): SessionSnapshot | null {
    const stored = this.readSession(rootPath, sessionId);
    const transcriptDerived = this.options.transcriptStore.getRecoverySnapshot(rootPath, sessionId);
    if (!stored && !transcriptDerived) {
      return null;
    }

    const locator = this.options.storageLayout.findTranscriptLocator(rootPath, sessionId);
    const base =
      stored ??
      this.deriveSessionFromTranscript(rootPath, sessionId);
    if (!base) {
      return null;
    }

    if (!transcriptDerived) {
      return {
        ...base,
        parentSessionId: base.parentSessionId ?? locator?.parentSessionId ?? null
      };
    }

    const status =
      stored &&
      stored.messageCount >= transcriptDerived.messageCount &&
      stored.updatedAt >= transcriptDerived.updatedAt
        ? stored.status
        : transcriptDerived.status;

    return {
      ...base,
      title: stored?.title?.trim() || transcriptDerived.title || base.title,
      titleSource:
        stored?.titleSource ??
        (transcriptDerived.title ? "auto" : base.titleSource ?? "default"),
      kind: transcriptDerived.kind,
      sessionOrigin: stored?.sessionOrigin ?? base.sessionOrigin ?? "user",
      status,
      parentSessionId: stored?.parentSessionId ?? locator?.parentSessionId ?? null,
      taskId: transcriptDerived.taskId ?? stored?.taskId ?? null,
      latestUserPrompt: transcriptDerived.latestUserPrompt,
      latestPromptId: transcriptDerived.latestPromptId,
      latestToolCallId: transcriptDerived.latestToolCallId,
      latestToolName: transcriptDerived.latestToolName,
      lastMessageAt: transcriptDerived.lastMessageAt,
      messageCount: transcriptDerived.messageCount,
      compactedMessageCount: stored?.compactedMessageCount ?? base.compactedMessageCount,
      contextUsage: stored?.contextUsage ?? base.contextUsage ?? null,
      createdAt: stored?.createdAt ?? base.createdAt,
      updatedAt: transcriptDerived.updatedAt
    };
  }

  private listKnownSessionIds(rootPath: string): string[] {
    const sessionIds = new Set<string>();
    const workspaceState = this.readWorkspaceState(rootPath);
    for (const sessionId of workspaceState?.sessionIds ?? []) {
      sessionIds.add(sessionId);
    }

    for (const locator of this.options.storageLayout.listTranscriptLocators(rootPath)) {
      sessionIds.add(locator.sessionId);
    }

    const projectDir = this.options.storageLayout.getProjectDir(rootPath);
    if (fs.existsSync(projectDir)) {
      for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const statePath = this.options.storageLayout.getSessionStatePath(rootPath, entry.name);
          if (fs.existsSync(statePath)) {
            sessionIds.add(entry.name);
          }
        }
      }
    }

    const legacySessionsDir = `${this.options.storageLayout.getLegacyWorkspaceDir(rootPath)}/sessions`;
    if (fs.existsSync(legacySessionsDir)) {
      for (const fileName of fs.readdirSync(legacySessionsDir)) {
        if (fileName.endsWith(".json")) {
          sessionIds.add(fileName.replace(/\.json$/, ""));
        }
      }
    }

    return [...sessionIds];
  }

  listWorkspaces(): WorkspaceSnapshot[] {
    const workspaces = new Map<string, WorkspaceSnapshot>();
    const projectsDir = this.options.storageLayout.getProjectsDir();
    if (fs.existsSync(projectsDir)) {
      for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const statePath = path.join(projectsDir, entry.name, "workspace.json");
        const state = this.readWorkspaceStateFile(statePath);
        if (state?.workspace) {
          workspaces.set(state.workspace.id, state.workspace);
        }
      }
    }

    const legacyRoot = this.options.storageLayout.getLegacyWorkspacesDir();
    if (fs.existsSync(legacyRoot)) {
      for (const entry of fs.readdirSync(legacyRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const statePath = path.join(legacyRoot, entry.name, "workspace.json");
        const state = this.readWorkspaceStateFile(statePath);
        if (state?.workspace && !workspaces.has(state.workspace.id)) {
          workspaces.set(state.workspace.id, state.workspace);
        }
      }
    }

    return [...workspaces.values()].sort((left, right) =>
      (right.lastOpenedAt ?? "").localeCompare(left.lastOpenedAt ?? "")
    );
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
      const existing = this.hydrateSession(workspace.rootPath, workspaceState.currentSessionId);
      if (existing) {
        return existing;
      }
    }

    const existingSessions = this.listSessions(workspace.rootPath);
    if (existingSessions.length > 0) {
      const latestSession = existingSessions[0];
      this.writeWorkspaceState(workspace.rootPath, {
        workspace,
        currentSessionId: latestSession.id,
        sessionIds: [latestSession.id, ...(workspaceState?.sessionIds ?? []).filter((id) => id !== latestSession.id)]
      });
      return latestSession;
    }

    return this.createSession(workspace);
  }

  createSession(
    workspace: WorkspaceSnapshot,
    input: {
      title?: string;
      parentSessionId?: string | null;
      kind?: SessionSnapshot["kind"];
      sessionOrigin?: SessionOrigin;
      taskId?: string | null;
      makeCurrent?: boolean;
    } = {}
  ): SessionSnapshot {
    const now = this.options.nowIso();
    const session: SessionSnapshot = {
      id: this.options.createId("session"),
      workspaceId: workspace.id,
      title: input.title?.trim() || SessionStore.DEFAULT_SESSION_TITLE,
      titleSource: input.title?.trim() ? "manual" : "default",
      kind: input.kind ?? "primary",
      sessionOrigin: input.sessionOrigin ?? "user",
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
      contextUsage: null,
      createdAt: now,
      updatedAt: now
    };

    const workspaceState = this.readWorkspaceState(workspace.rootPath);
    const makeCurrent = input.makeCurrent ?? (input.kind ?? "primary") !== "sidechain";
    this.writeSession(workspace.rootPath, session);
    this.writeWorkspaceState(workspace.rootPath, {
      workspace,
      currentSessionId: makeCurrent ? session.id : workspaceState?.currentSessionId ?? null,
      sessionIds: [session.id, ...(workspaceState?.sessionIds ?? []).filter((id) => id !== session.id)]
    });

    return session;
  }

  getSession(rootPath: string, sessionId: string): SessionSnapshot | null {
    return this.hydrateSession(rootPath, sessionId);
  }

  listSessions(rootPath: string): SessionSnapshot[] {
    return this.listKnownSessionIds(rootPath)
      .map((sessionId) => this.hydrateSession(rootPath, sessionId))
      .filter((session): session is SessionSnapshot => session !== null)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  selectSession(rootPath: string, sessionId: string): SessionSnapshot {
    const workspaceState = this.readWorkspaceState(rootPath);
    const session = this.hydrateSession(rootPath, sessionId);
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
    const current = this.hydrateSession(rootPath, sessionId);
    if (!current) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const next: SessionSnapshot = {
      ...current,
      title: update.title ?? current.title,
      titleSource: update.titleSource ?? current.titleSource,
      status: update.status ?? current.status,
      parentSessionId:
        update.parentSessionId === undefined ? current.parentSessionId : update.parentSessionId,
      taskId: update.taskId === undefined ? current.taskId : update.taskId,
      kind: current.kind,
      sessionOrigin: current.sessionOrigin ?? "user",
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
      contextUsage:
        update.contextUsage === undefined ? current.contextUsage : update.contextUsage,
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

  deleteSession(rootPath: string, sessionId: string): void {
    const session = this.hydrateSession(rootPath, sessionId);
    const workspaceState = this.readWorkspaceState(rootPath);
    if (!session || !workspaceState) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const preferredSessionStatePath = this.options.storageLayout.getSessionStatePath(rootPath, sessionId);
    const resolvedSessionStatePath = this.options.storageLayout.resolveSessionStatePath(rootPath, sessionId);
    const resolvedTranscriptPath = this.options.storageLayout.resolveTranscriptPath(rootPath, {
      sessionId,
      kind: session.kind,
      parentSessionId: session.parentSessionId
    });
    const resolvedCompactionPath = this.options.storageLayout.resolveCompactionPath(rootPath, sessionId);
    const sessionMemoryPath = this.options.storageLayout.getSessionMemoryPath(rootPath, sessionId);
    const sessionDir = this.options.storageLayout.getSessionDir(rootPath, sessionId);
    const workspaceSessionDir = this.options.storageLayout.getWorkspaceSessionDir(rootPath, sessionId);
    const sessionTempDir = this.options.storageLayout.getSessionTempDir(rootPath, sessionId);
    const legacySessionPath = this.options.storageLayout.getLegacySessionStatePath(rootPath, sessionId);
    const legacyTranscriptPath = this.options.storageLayout.getLegacyTranscriptPath(rootPath, sessionId);
    const legacyCompactionPath = this.options.storageLayout.getLegacyCompactionPath(rootPath, sessionId);

    for (const filePath of [
      resolvedTranscriptPath,
      resolvedCompactionPath,
      sessionMemoryPath,
      resolvedSessionStatePath,
      preferredSessionStatePath,
      legacySessionPath,
      legacyTranscriptPath,
      legacyCompactionPath
    ]) {
      if (filePath && fs.existsSync(filePath)) {
        fs.rmSync(filePath, { force: true });
      }
    }

    if (session.kind === "sidechain" && session.parentSessionId) {
      const subagentMetaPath = this.options.storageLayout.getSubagentMetaPath(
        rootPath,
        session.parentSessionId,
        session.id
      );
      if (fs.existsSync(subagentMetaPath)) {
        fs.rmSync(subagentMetaPath, { force: true });
      }
    }

    for (const directoryPath of [sessionDir, workspaceSessionDir, sessionTempDir]) {
      if (fs.existsSync(directoryPath)) {
        fs.rmSync(directoryPath, { recursive: true, force: true });
      }
    }

    this.invalidateSessionCache(rootPath, sessionId);

    this.writeWorkspaceState(rootPath, {
      workspace: workspaceState.workspace,
      currentSessionId:
        workspaceState.currentSessionId === sessionId ? null : workspaceState.currentSessionId,
      sessionIds: workspaceState.sessionIds.filter((id) => id !== sessionId)
    });
  }
}
