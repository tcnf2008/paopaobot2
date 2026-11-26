import fs from "node:fs";
import path from "node:path";
import type {
  SessionSnapshot,
  SessionContextUsageSnapshot,
  SessionOrigin,
  ThinkingEffort,
  WorkspaceSnapshot,
  WorkspaceFolderSnapshot
} from "@paopao/shared";
import { getWorkspaceDefaultCwd } from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout } from "./storageLayout.ts";
import { TranscriptStore } from "./TranscriptStore.ts";

type SessionStoreOptions = {
  createId: (prefix: string) => string;
  nowIso: () => string;
  storageLayout: StorageLayout;
  transcriptStore: TranscriptStore;
  workspaceIdFromRoot?: (rootPath: string) => string;
  resolveInitialSessionModel?: () => {
    modelId: string | null;
    thinkingEffort: ThinkingEffort | null;
  };
};

type SessionUpdate = {
  title?: string;
  titleSource?: SessionSnapshot["titleSource"];
  status?: SessionSnapshot["status"];
  parentSessionId?: string | null;
  taskId?: string | null;
  modelId?: string | null;
  thinkingEffort?: ThinkingEffort | null;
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
  private static readonly TERMINAL_SESSION_STATUSES = new Set<SessionSnapshot["status"]>([
    "idle",
    "waiting_user",
    "requires_action",
    "error"
  ]);
  private static readonly FAST_PATH_SMALL_FILE_BYTES = 256 * 1024;
  private static readonly FAST_PATH_MTIME_GRACE_MS = 5_000;

  private readonly sessionCache = new Map<string, SessionSnapshot | null>();
  private readonly sessionCacheKnown = new Set<string>();
  private readonly workspaceStateCache = new Map<string, WorkspaceState | null>();
  private readonly workspaceStateCacheKnown = new Set<string>();

  private resolveKey(workspaceRef: string): string {
    return this.options.storageLayout.resolveWorkspaceId(workspaceRef);
  }

  private sessionCacheKey(workspaceRef: string, sessionId: string): string {
    return `${this.resolveKey(workspaceRef)} ${sessionId}`;
  }

  private invalidateSessionCache(workspaceRef: string, sessionId: string): void {
    const key = this.sessionCacheKey(workspaceRef, sessionId);
    this.sessionCacheKnown.delete(key);
    this.sessionCache.delete(key);
  }

  private readWorkspaceStateFile(statePath: string): WorkspaceState | null {
    if (!fs.existsSync(statePath)) {
      return null;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<WorkspaceState>;
      if (!parsed?.workspace) {
        return null;
      }

      const workspace = this.normalizeWorkspaceSnapshot(parsed.workspace);
      return {
        workspace,
        currentSessionId: parsed.currentSessionId ?? null,
        sessionIds: Array.isArray(parsed.sessionIds) ? parsed.sessionIds : []
      };
    } catch {
      return null;
    }
  }

  private normalizeWorkspaceSnapshot(raw: any): WorkspaceSnapshot {
    const now = this.options.nowIso();
    const id = typeof raw.id === "string" ? raw.id : this.options.createId("ws");
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "工作区";
    const rawFolders = Array.isArray(raw.folders) ? raw.folders : [];
    
    // 如果没有 folders 但有老版的 rootPath，自动迁移为单 folder
    const folders: WorkspaceFolderSnapshot[] = rawFolders.length > 0
      ? rawFolders.map((f: any, idx: number) => ({
          id: typeof f.id === "string" ? f.id : `fld_${idx + 1}`,
          name: typeof f.name === "string" && f.name.trim() ? f.name.trim() : path.basename(f.path || `folder_${idx + 1}`),
          path: typeof f.path === "string" ? path.resolve(f.path) : "",
          isDefaultCwd: Boolean(f.isDefaultCwd),
          addedAt: typeof f.addedAt === "string" ? f.addedAt : now
        })).filter((f: WorkspaceFolderSnapshot) => Boolean(f.path))
      : (typeof raw.rootPath === "string" && raw.rootPath.trim()
          ? [{
              id: "fld_1",
              name: path.basename(path.resolve(raw.rootPath)) || "root",
              path: path.resolve(raw.rootPath),
              isDefaultCwd: true,
              addedAt: now
            }]
          : []);

    // 确定 defaultFolderId
    let defaultFolderId = typeof raw.defaultFolderId === "string" ? raw.defaultFolderId : null;
    if (!defaultFolderId || !folders.some((f) => f.id === defaultFolderId)) {
      const markedDefault = folders.find((f) => f.isDefaultCwd);
      defaultFolderId = markedDefault?.id ?? (folders[0]?.id ?? null);
    }

    // 确保有且仅有一个 isDefaultCwd 为 true
    for (const folder of folders) {
      folder.isDefaultCwd = folder.id === defaultFolderId;
    }

    const defaultCwd = folders.find((f) => f.id === defaultFolderId)?.path ?? folders[0]?.path ?? "";

    return {
      id,
      name,
      folders,
      defaultFolderId,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : now,
      lastOpenedAt: typeof raw.lastOpenedAt === "string" ? raw.lastOpenedAt : now,
      rootPath: defaultCwd
    };
  }

  private readWorkspaceState(workspaceRef: string): WorkspaceState | null {
    const key = this.resolveKey(workspaceRef);
    if (this.workspaceStateCacheKnown.has(key)) {
      return this.workspaceStateCache.get(key) ?? null;
    }
    const statePath = this.options.storageLayout.resolveWorkspaceStatePath(key);
    const state = statePath ? this.readWorkspaceStateFile(statePath) : null;
    this.workspaceStateCacheKnown.add(key);
    this.workspaceStateCache.set(key, state);
    return state;
  }

  private writeWorkspaceState(workspaceRef: string, state: WorkspaceState): void {
    const key = this.resolveKey(workspaceRef);
    const statePath = this.options.storageLayout.getWorkspaceStatePath(key);
    this.options.storageLayout.ensureDir(statePath);
    writeJsonAtomic(statePath, state);
    this.workspaceStateCacheKnown.add(key);
    this.workspaceStateCache.set(key, state);
  }

  private writeSession(workspaceRef: string, session: SessionSnapshot): void {
    const key = this.resolveKey(workspaceRef);
    const sessionPath = this.options.storageLayout.getSessionStatePath(key, session.id);
    this.options.storageLayout.ensureDir(sessionPath);
    writeJsonAtomic(sessionPath, session);
    const cacheKey = this.sessionCacheKey(key, session.id);
    this.sessionCacheKnown.add(cacheKey);
    this.sessionCache.set(cacheKey, session);
  }

  private readSession(workspaceRef: string, sessionId: string): SessionSnapshot | null {
    const key = this.resolveKey(workspaceRef);
    const cacheKey = this.sessionCacheKey(key, sessionId);
    if (this.sessionCacheKnown.has(cacheKey)) {
      return this.sessionCache.get(cacheKey) ?? null;
    }

    const session = this.readSessionFromDisk(key, sessionId);
    this.sessionCacheKnown.add(cacheKey);
    this.sessionCache.set(cacheKey, session);
    return session;
  }

  private readSessionFromDisk(workspaceRef: string, sessionId: string): SessionSnapshot | null {
    const key = this.resolveKey(workspaceRef);
    const sessionPath = this.options.storageLayout.resolveSessionStatePath(key, sessionId);
    if (!sessionPath || !fs.existsSync(sessionPath)) {
      return null;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(sessionPath, "utf8")) as SessionSnapshot;
      return {
        ...parsed,
        titleSource: parsed.titleSource ?? "default",
        sessionOrigin: parsed.sessionOrigin ?? "user",
        modelId: parsed.modelId ?? null,
        thinkingEffort: parsed.thinkingEffort ?? null
      };
    } catch {
      return null;
    }
  }

  private deriveSessionFromTranscript(
    workspaceRef: string,
    sessionId: string
  ): SessionSnapshot | null {
    const key = this.resolveKey(workspaceRef);
    const recovery = this.options.transcriptStore.getRecoverySnapshot(key, sessionId);
    if (!recovery) {
      return null;
    }

    const locator = this.options.storageLayout.findTranscriptLocator(key, sessionId);
    return {
      id: sessionId,
      workspaceId: key,
      title: recovery.title ?? SessionStore.DEFAULT_SESSION_TITLE,
      titleSource: recovery.title ? "auto" : "default",
      kind: recovery.kind,
      sessionOrigin: "user",
      status: recovery.status,
      parentSessionId: locator?.parentSessionId ?? null,
      taskId: recovery.taskId,
      modelId: null,
      thinkingEffort: null,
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

  private canUseStoredSessionFastPath(
    workspaceKey: string,
    sessionId: string,
    stored: SessionSnapshot
  ): boolean {
    if (!SessionStore.TERMINAL_SESSION_STATUSES.has(stored.status)) {
      return false;
    }

    const cachedCount = this.options.transcriptStore.getCachedMessageCount(workspaceKey, sessionId);
    if (cachedCount !== null) {
      return cachedCount === (stored.messageCount ?? 0);
    }

    const transcriptPath = this.options.storageLayout.resolveTranscriptPath(workspaceKey, {
      sessionId,
      kind: stored.kind,
      parentSessionId: stored.parentSessionId
    });
    if (!transcriptPath) {
      return true;
    }

    let transcriptStat: fs.Stats;
    try {
      transcriptStat = fs.statSync(transcriptPath);
    } catch {
      return true;
    }

    if (transcriptStat.size === 0) {
      return true;
    }

    if ((stored.messageCount ?? 0) <= 0) {
      return false;
    }

    const sessionPath = this.options.storageLayout.resolveSessionStatePath(workspaceKey, sessionId);
    if (!sessionPath) {
      return false;
    }

    let sessionStat: fs.Stats;
    try {
      sessionStat = fs.statSync(sessionPath);
    } catch {
      return false;
    }

    if (transcriptStat.mtimeMs < sessionStat.mtimeMs) {
      return true;
    }

    if (
      transcriptStat.mtimeMs <= sessionStat.mtimeMs &&
      (transcriptStat.size >= SessionStore.FAST_PATH_SMALL_FILE_BYTES ||
        Date.now() - transcriptStat.mtimeMs > SessionStore.FAST_PATH_MTIME_GRACE_MS)
    ) {
      return true;
    }

    return false;
  }

  private hydrateSession(workspaceRef: string, sessionId: string): SessionSnapshot | null {
    const key = this.resolveKey(workspaceRef);
    const stored = this.readSession(key, sessionId);
    if (stored && this.canUseStoredSessionFastPath(key, sessionId, stored)) {
      return stored;
    }
    const transcriptDerived = this.options.transcriptStore.getRecoverySnapshot(key, sessionId);
    if (!stored && !transcriptDerived) {
      return null;
    }

    const locator = this.options.storageLayout.findTranscriptLocator(key, sessionId);
    const base = stored ?? this.deriveSessionFromTranscript(key, sessionId);
    if (!base) {
      return null;
    }

    if (!transcriptDerived) {
      return base;
    }

    const status: SessionSnapshot["status"] =
      stored?.status === "compacting" || stored?.status === "waiting_user"
        ? stored.status
        : (stored?.status === "idle" && (stored.messageCount ?? 0) >= transcriptDerived.messageCount
            ? "idle"
            : transcriptDerived.status);

    return {
      ...base,
      workspaceId: base.workspaceId || key,
      title: stored?.title ?? transcriptDerived.title ?? base.title ?? SessionStore.DEFAULT_SESSION_TITLE,
      titleSource:
        stored?.titleSource ??
        (transcriptDerived.title ? "auto" : base.titleSource ?? "default"),
      kind: transcriptDerived.kind,
      sessionOrigin: stored?.sessionOrigin ?? base.sessionOrigin ?? "user",
      status,
      parentSessionId: stored?.parentSessionId ?? locator?.parentSessionId ?? null,
      taskId: transcriptDerived.taskId ?? stored?.taskId ?? null,
      modelId: stored?.modelId ?? base.modelId ?? null,
      thinkingEffort: stored?.thinkingEffort ?? base.thinkingEffort ?? null,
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

  private listKnownSessionIds(workspaceRef: string): string[] {
    const key = this.resolveKey(workspaceRef);
    const sessionIds = new Set<string>();
    const workspaceState = this.readWorkspaceState(key);
    for (const sessionId of workspaceState?.sessionIds ?? []) {
      sessionIds.add(sessionId);
    }

    for (const locator of this.options.storageLayout.listTranscriptLocators(key)) {
      sessionIds.add(locator.sessionId);
    }

    const projectDir = this.options.storageLayout.getProjectDir(key);
    if (fs.existsSync(projectDir)) {
      for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const statePath = this.options.storageLayout.getSessionStatePath(key, entry.name);
          if (fs.existsSync(statePath)) {
            sessionIds.add(entry.name);
          }
        }
      }
    }

    return [...sessionIds];
  }

  listWorkspaces(): WorkspaceSnapshot[] {
    const workspaces = new Map<string, WorkspaceSnapshot>();
    const workspacesDir = this.options.storageLayout.getWorkspacesDir();
    if (fs.existsSync(workspacesDir)) {
      for (const entry of fs.readdirSync(workspacesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const statePath = path.join(workspacesDir, entry.name, "workspace.json");
        const state = this.readWorkspaceStateFile(statePath);
        if (state?.workspace) {
          workspaces.set(state.workspace.id, state.workspace);
        }
      }
    }

    return [...workspaces.values()].sort((left, right) =>
      (right.lastOpenedAt ?? "").localeCompare(left.lastOpenedAt ?? "")
    );
  }

  getWorkspace(workspaceRef: string): WorkspaceSnapshot | null {
    return this.readWorkspaceState(workspaceRef)?.workspace ?? null;
  }

  /**
   * 创建或打开工作区。输入可以是一个物理路径（兼容老用法），也可以是完整的配置对象。
   */
  upsertWorkspace(input: string | Partial<WorkspaceSnapshot>): WorkspaceSnapshot {
    const now = this.options.nowIso();
    if (typeof input === "string") {
      const workspaceRef = input;
      const key = this.resolveKey(workspaceRef);
      const existingState = this.readWorkspaceState(key);
      if (existingState?.workspace) {
        const workspace: WorkspaceSnapshot = {
          ...existingState.workspace,
          lastOpenedAt: now
        };
        this.writeWorkspaceState(key, {
          ...existingState,
          workspace
        });
        return workspace;
      }

      // 新建基于该物理路径的 Workspace
      const normalizedPath = path.resolve(workspaceRef);
      const baseName = path.basename(normalizedPath) || normalizedPath;
      const folderId = "fld_1";
      const folders: WorkspaceFolderSnapshot[] = [
        {
          id: folderId,
          name: baseName,
          path: normalizedPath,
          isDefaultCwd: true,
          addedAt: now
        }
      ];

      const workspace: WorkspaceSnapshot = {
        id: key,
        name: baseName,
        folders,
        defaultFolderId: folderId,
        createdAt: now,
        lastOpenedAt: now,
        rootPath: normalizedPath
      };

      this.writeWorkspaceState(key, {
        workspace,
        currentSessionId: null,
        sessionIds: []
      });
      return workspace;
    }

    // 传入的是结构体
    const rawWorkspace = input;
    const workspace = this.normalizeWorkspaceSnapshot(rawWorkspace);
    const key = workspace.id;
    const existingState = this.readWorkspaceState(key);

    this.writeWorkspaceState(key, {
      workspace: {
        ...workspace,
        lastOpenedAt: now
      },
      currentSessionId: existingState?.currentSessionId ?? null,
      sessionIds: existingState?.sessionIds ?? []
    });

    return workspace;
  }

  createWorkspace(input: {
    id?: string;
    name?: string;
    folderPaths?: string[];
    folders?: Array<{ name?: string; path: string }>;
  }): WorkspaceSnapshot {
    const now = this.options.nowIso();
    const id = input.id ?? this.options.createId("ws");
    const rawFolders: Array<{ name?: string; path: string }> =
      input.folders ?? (input.folderPaths ?? []).map((p) => ({ path: p }));
    const folders: WorkspaceFolderSnapshot[] = rawFolders.map((f, idx) => {
      const resolved = path.resolve(f.path);
      return {
        id: `fld_${this.options.createId("fld")}`,
        name: f.name?.trim() || path.basename(resolved) || `folder_${idx + 1}`,
        path: resolved,
        isDefaultCwd: idx === 0,
        addedAt: now
      };
    });

    const defaultFolderId = folders[0]?.id ?? null;
    const defaultName = folders[0]?.name ?? "新工作区";
    const workspace: WorkspaceSnapshot = {
      id,
      name: input.name?.trim() || defaultName,
      folders,
      defaultFolderId,
      createdAt: now,
      lastOpenedAt: now,
      rootPath: folders[0]?.path ?? ""
    };

    this.writeWorkspaceState(id, {
      workspace,
      currentSessionId: null,
      sessionIds: []
    });

    return workspace;
  }

  addFolders(workspaceRef: string, folderPaths: string[]): WorkspaceSnapshot {
    const key = this.resolveKey(workspaceRef);
    const state = this.readWorkspaceState(key);
    if (!state) {
      throw new Error(`Workspace not found: ${workspaceRef}`);
    }

    const now = this.options.nowIso();
    const existingPaths = new Set(state.workspace.folders.map((f) => path.resolve(f.path)));
    const newFolders: WorkspaceFolderSnapshot[] = [];

    for (const rawPath of folderPaths) {
      const resolved = path.resolve(rawPath);
      if (!existingPaths.has(resolved)) {
        existingPaths.add(resolved);
        newFolders.push({
          id: `fld_${this.options.createId("fld")}`,
          name: path.basename(resolved) || "folder",
          path: resolved,
          isDefaultCwd: false,
          addedAt: now
        });
      }
    }

    if (newFolders.length === 0) {
      return state.workspace;
    }

    const updatedFolders = [...state.workspace.folders, ...newFolders];
    const defaultFolderId = state.workspace.defaultFolderId ?? updatedFolders[0]?.id ?? null;
    const updatedWorkspace: WorkspaceSnapshot = {
      ...state.workspace,
      folders: updatedFolders,
      defaultFolderId,
      rootPath: updatedFolders.find((f) => f.id === defaultFolderId)?.path ?? updatedFolders[0]?.path ?? ""
    };

    this.writeWorkspaceState(key, {
      ...state,
      workspace: updatedWorkspace
    });

    return updatedWorkspace;
  }

  removeFolder(workspaceRef: string, folderId: string): WorkspaceSnapshot {
    const key = this.resolveKey(workspaceRef);
    const state = this.readWorkspaceState(key);
    if (!state) {
      throw new Error(`Workspace not found: ${workspaceRef}`);
    }

    const updatedFolders = state.workspace.folders.filter((f) => f.id !== folderId);
    let nextDefaultFolderId = state.workspace.defaultFolderId;
    if (nextDefaultFolderId === folderId) {
      nextDefaultFolderId = updatedFolders[0]?.id ?? null;
    }

    for (const folder of updatedFolders) {
      folder.isDefaultCwd = folder.id === nextDefaultFolderId;
    }

    const updatedWorkspace: WorkspaceSnapshot = {
      ...state.workspace,
      folders: updatedFolders,
      defaultFolderId: nextDefaultFolderId,
      rootPath: updatedFolders.find((f) => f.id === nextDefaultFolderId)?.path ?? updatedFolders[0]?.path ?? ""
    };

    this.writeWorkspaceState(key, {
      ...state,
      workspace: updatedWorkspace
    });

    return updatedWorkspace;
  }

  setDefaultFolder(workspaceRef: string, folderId: string): WorkspaceSnapshot {
    const key = this.resolveKey(workspaceRef);
    const state = this.readWorkspaceState(key);
    if (!state) {
      throw new Error(`Workspace not found: ${workspaceRef}`);
    }

    const target = state.workspace.folders.find((f) => f.id === folderId);
    if (!target) {
      throw new Error(`Folder not found in workspace: ${folderId}`);
    }

    for (const folder of state.workspace.folders) {
      folder.isDefaultCwd = folder.id === folderId;
    }

    const updatedWorkspace: WorkspaceSnapshot = {
      ...state.workspace,
      defaultFolderId: folderId,
      rootPath: target.path
    };

    this.writeWorkspaceState(key, {
      ...state,
      workspace: updatedWorkspace
    });

    return updatedWorkspace;
  }

  renameWorkspace(workspaceRef: string, name: string): WorkspaceSnapshot {
    const key = this.resolveKey(workspaceRef);
    const state = this.readWorkspaceState(key);
    if (!state) {
      throw new Error(`Workspace not found: ${workspaceRef}`);
    }

    const updatedWorkspace: WorkspaceSnapshot = {
      ...state.workspace,
      name: name.trim() || state.workspace.name
    };

    this.writeWorkspaceState(key, {
      ...state,
      workspace: updatedWorkspace
    });

    return updatedWorkspace;
  }

  getOrCreateLatestSession(workspace: WorkspaceSnapshot): SessionSnapshot {
    const key = workspace.id;
    const workspaceState = this.readWorkspaceState(key);
    if (workspaceState?.currentSessionId) {
      const existing = this.hydrateSession(key, workspaceState.currentSessionId);
      if (existing) {
        return existing;
      }
    }

    const existingSessions = this.listSessions(key);
    if (existingSessions.length > 0) {
      const latestSession = existingSessions[0];
      this.writeWorkspaceState(key, {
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
      modelId?: string | null;
      thinkingEffort?: ThinkingEffort | null;
      makeCurrent?: boolean;
    } = {}
  ): SessionSnapshot {
    const now = this.options.nowIso();
    const key = workspace.id;
    const kind = input.kind ?? "primary";
    const sessionOrigin = input.sessionOrigin ?? "user";
    const resolvedInitial =
      input.modelId === undefined && kind === "primary" && sessionOrigin === "user"
        ? this.options.resolveInitialSessionModel?.()
        : undefined;
    const session: SessionSnapshot = {
      id: this.options.createId("session"),
      workspaceId: key,
      title: input.title?.trim() || SessionStore.DEFAULT_SESSION_TITLE,
      titleSource: input.title?.trim() ? "manual" : "default",
      kind,
      sessionOrigin,
      status: "idle",
      parentSessionId: input.parentSessionId ?? null,
      taskId: input.taskId ?? null,
      modelId: input.modelId !== undefined ? input.modelId : resolvedInitial?.modelId ?? null,
      thinkingEffort:
        input.thinkingEffort !== undefined
          ? input.thinkingEffort
          : resolvedInitial?.thinkingEffort ?? null,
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

    const workspaceState = this.readWorkspaceState(key);
    const makeCurrent = input.makeCurrent ?? (input.kind ?? "primary") !== "sidechain";
    this.writeSession(key, session);
    this.writeWorkspaceState(key, {
      workspace,
      currentSessionId: makeCurrent ? session.id : workspaceState?.currentSessionId ?? null,
      sessionIds: [session.id, ...(workspaceState?.sessionIds ?? []).filter((id) => id !== session.id)]
    });

    return session;
  }

  getSession(workspaceRef: string, sessionId: string): SessionSnapshot | null {
    return this.hydrateSession(workspaceRef, sessionId);
  }

  listSessions(workspaceRef: string): SessionSnapshot[] {
    const key = this.resolveKey(workspaceRef);
    return this.listKnownSessionIds(key)
      .map((sessionId) => this.hydrateSession(key, sessionId))
      .filter((session): session is SessionSnapshot => session !== null)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  selectSession(workspaceRef: string, sessionId: string): SessionSnapshot {
    const key = this.resolveKey(workspaceRef);
    const workspaceState = this.readWorkspaceState(key);
    const session = this.hydrateSession(key, sessionId);
    if (!workspaceState || !session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    this.writeWorkspaceState(key, {
      workspace: workspaceState.workspace,
      currentSessionId: session.id,
      sessionIds: [session.id, ...workspaceState.sessionIds.filter((id) => id !== session.id)]
    });

    return session;
  }

  updateSession(workspaceRef: string, sessionId: string, update: SessionUpdate): SessionSnapshot {
    const key = this.resolveKey(workspaceRef);
    const current = this.hydrateSession(key, sessionId);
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
      modelId: update.modelId === undefined ? current.modelId ?? null : update.modelId,
      thinkingEffort:
        update.thinkingEffort === undefined ? current.thinkingEffort ?? null : update.thinkingEffort,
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

    this.writeSession(key, next);
    const workspaceState = this.readWorkspaceState(key);
    if (workspaceState) {
      this.writeWorkspaceState(key, {
        workspace: workspaceState.workspace,
        currentSessionId: workspaceState.currentSessionId === sessionId ? sessionId : workspaceState.currentSessionId,
        sessionIds: [sessionId, ...workspaceState.sessionIds.filter((id) => id !== sessionId)]
      });
    }

    return next;
  }

  getCurrentSessionId(workspaceRef: string): string | null {
    return this.readWorkspaceState(workspaceRef)?.currentSessionId ?? null;
  }

  deleteSession(workspaceRef: string, sessionId: string): void {
    const key = this.resolveKey(workspaceRef);
    const session = this.hydrateSession(key, sessionId);
    const workspaceState = this.readWorkspaceState(key);
    if (!session || !workspaceState) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const preferredSessionStatePath = this.options.storageLayout.getSessionStatePath(key, sessionId);
    const resolvedSessionStatePath = this.options.storageLayout.resolveSessionStatePath(key, sessionId);
    const resolvedTranscriptPath = this.options.storageLayout.resolveTranscriptPath(key, {
      sessionId,
      kind: session.kind,
      parentSessionId: session.parentSessionId
    });
    const resolvedCompactionPath = this.options.storageLayout.resolveCompactionPath(key, sessionId);
    const sessionMemoryPath = this.options.storageLayout.getSessionMemoryPath(key, sessionId);
    const sessionDir = this.options.storageLayout.getSessionDir(key, sessionId);
    const workspaceSessionDir = this.options.storageLayout.getWorkspaceSessionDir(key, sessionId);
    const sessionTempDir = this.options.storageLayout.getSessionTempDir(key, sessionId);
    const legacySessionPath = this.options.storageLayout.getLegacySessionStatePath(key, sessionId);
    const legacyTranscriptPath = this.options.storageLayout.getLegacyTranscriptPath(key, sessionId);
    const legacyCompactionPath = this.options.storageLayout.getLegacyCompactionPath(key, sessionId);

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
        key,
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

    this.invalidateSessionCache(key, sessionId);
    this.options.transcriptStore.evictSession(key, sessionId);

    this.writeWorkspaceState(key, {
      workspace: workspaceState.workspace,
      currentSessionId:
        workspaceState.currentSessionId === sessionId ? null : workspaceState.currentSessionId,
      sessionIds: workspaceState.sessionIds.filter((id) => id !== sessionId)
    });
  }
}
