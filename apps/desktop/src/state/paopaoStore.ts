import { useEffect, useSyncExternalStore } from "react";
import type {
  PendingAttachmentInput,
  AppSettings,
  AppStateSnapshot,
  BrowserSessionSnapshot,
  CreateWorkspaceInput,
  AddWorkspaceFoldersInput,
  RemoveWorkspaceFolderInput,
  SetWorkspaceDefaultFolderInput,
  ImportMcpServersJsonInput,
  McpServerActionInput,
  McpServersSnapshot,
  ToggleMcpServerInput,
  UpsertMcpServerInput,
  RenameWorkspaceInput,
  RuntimeEvent,
  RuntimeStreamDelta,
  SessionSnapshot,
  SidebarSnapshot,
  SkillLibrarySnapshot,
  TaskSnapshot,
  ThinkingEffort,
  TranscriptMessageSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import {
  isSimulatedToolCallText,
  sanitizeAssistantTextForDisplay
} from "@paopao/shared";

type StreamingPreviewState = {
  isStreaming: boolean;
  text: string;
  thought: string;
  toolName: string | null;
  toolArguments: string;
};

type PendingToolApproval = {
  approvalId: string;
  workspaceId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  reason: string;
  riskLevel: "medium" | "high";
  category: string;
  inputSummary: string;
};

type PaopaoState = {
  appSettings: AppSettings;
  appSettingsLoaded: boolean;
  bootstrapLoaded: boolean;
  sidebar: SidebarSnapshot;
  workspace: WorkspaceSnapshot | null;
  session: SessionSnapshot | null;
  sessions: SessionSnapshot[];
  tasks: TaskSnapshot[];
  messages: TranscriptMessageSnapshot[];
  skillLibrary: SkillLibrarySnapshot;
  mcpServers: McpServersSnapshot | null;
  mcpLoading: boolean;
  browserSession: BrowserSessionSnapshot | null;
  streamingText: string;
  streamingThought: string;
  streamingToolName: string | null;
  streamingToolArguments: string;
  isStreaming: boolean;
  busyLabel: string | null;
  errorText: string | null;
  pendingToolApprovals: PendingToolApproval[];
};

type StateUpdater = (current: PaopaoState) => PaopaoState;

const INITIAL_STATE: PaopaoState = {
  appSettings: {
    accessPermission: "workspace_only",
    models: [],
    defaultModelId: null,
    lastUsedModelId: null,
    lastUsedThinkingEffort: null,
    llmBaseUrl: "",
    llmApiKey: "",
    llmModel: "",
    llmContextWindowTokens: 128_000,
    llmMaxOutputTokens: 8_192,
    maxToolIterations: 1_000,
    isTaskPanelCollapsed: false
  },
  appSettingsLoaded: false,
  bootstrapLoaded: false,
  sidebar: {
    groups: [],
    activeWorkspaceId: null,
    activeSessionId: null
  },
  workspace: null,
  session: null,
  sessions: [],
  tasks: [],
  messages: [],
  skillLibrary: {
    skills: []
  },
  mcpServers: null,
  mcpLoading: false,
  browserSession: null,
  streamingText: "",
  streamingThought: "",
  streamingToolName: null,
  streamingToolArguments: "",
  isStreaming: false,
  busyLabel: null,
  errorText: null,
  pendingToolApprovals: []
};

function shouldExposeTask(task: TaskSnapshot): boolean {
  return true;
}

function isTaskRelatedToSession(task: TaskSnapshot, sessionId: string): boolean {
  return task.sessionId === sessionId || task.childSessionId === sessionId;
}

function normalizeStreamingPreview(state: StreamingPreviewState): StreamingPreviewState {
  const toolName = state.toolName;
  const toolArguments = state.toolArguments;
  const text = isSimulatedToolCallText(state.text)
    ? ""
    : sanitizeAssistantTextForDisplay(state.text, Boolean(toolName)) ?? "";

  return {
    isStreaming: state.isStreaming,
    text,
    thought: state.thought,
    toolName,
    toolArguments
  };
}

function applyBlockSnapshot(
  delta: Extract<RuntimeStreamDelta, { type: "block_snapshot" }>
): StreamingPreviewState {
  const text = delta.blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  const thought = delta.blocks
    .filter((block) => block.type === "thinking")
    .map((block) => (block as { thinking: string }).thinking)
    .join("");
  const latestToolCall = [...delta.blocks]
    .reverse()
    .find((block) => block.type === "tool_call");

  return normalizeStreamingPreview({
    isStreaming: true,
    text,
    thought,
    toolName: latestToolCall?.toolName ?? null,
    toolArguments: latestToolCall?.argumentsJson ?? ""
  });
}

function applyStreamDeltaToState(
  current: StreamingPreviewState,
  delta: RuntimeStreamDelta
): StreamingPreviewState {
  if (delta.type === "block_snapshot") {
    return applyBlockSnapshot(delta);
  }

  if (delta.type === "thought_delta") {
    return normalizeStreamingPreview({
      ...current,
      isStreaming: true,
      thought: current.thought + delta.thoughtDelta
    });
  }

  if (delta.type === "text_delta") {
    return normalizeStreamingPreview({
      ...current,
      isStreaming: true,
      text: current.text + delta.textDelta
    });
  }

  if (delta.type === "tool_call_delta") {
    return normalizeStreamingPreview({
      ...current,
      isStreaming: true,
      toolName: delta.toolName ?? current.toolName,
      toolArguments: delta.argumentsDelta
        ? current.toolArguments + delta.argumentsDelta
        : current.toolArguments
    });
  }

  return {
    isStreaming: false,
    text: "",
    thought: "",
    toolName: null,
    toolArguments: ""
  };
}

function upsertMessage(
  items: TranscriptMessageSnapshot[],
  nextItem: TranscriptMessageSnapshot
): TranscriptMessageSnapshot[] {
  const existingIndex = items.findIndex((item) => item.id === nextItem.id);

  if (existingIndex === -1) {
    return [...items, nextItem].sort((left, right) => left.sequenceNo - right.sequenceNo);
  }

  return items.map((item, index) => (index === existingIndex ? nextItem : item));
}

function updateSidebarSessions(
  sidebar: SidebarSnapshot,
  workspaceId: string,
  sessions: SessionSnapshot[]
): SidebarSnapshot {
  return {
    ...sidebar,
    groups: sidebar.groups.map((group) =>
      group.workspace.id === workspaceId ? { ...group, sessions } : group
    )
  };
}

function updateSidebarSessionItem(
  sidebar: SidebarSnapshot,
  workspaceId: string,
  session: SessionSnapshot
): SidebarSnapshot {
  return {
    ...sidebar,
    groups: sidebar.groups.map((group) => {
      if (group.workspace.id !== workspaceId) {
        return group;
      }

      const existingIndex = group.sessions.findIndex((item) => item.id === session.id);
      const sessions =
        existingIndex === -1
          ? [session, ...group.sessions].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          : group.sessions
              .map((item, index) => (index === existingIndex ? session : item))
              .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

      return {
        ...group,
        sessions,
        currentSessionId: group.currentSessionId === session.id ? session.id : group.currentSessionId
      };
    })
  };
}

class PaopaoStore {
  private state = INITIAL_STATE;

  private listeners = new Set<() => void>();

  private streamingPreview: StreamingPreviewState = {
    isStreaming: false,
    text: "",
    thought: "",
    toolName: null,
    toolArguments: ""
  };

  private bootstrapStarted = false;

  private runtimeSubscriptionStarted = false;

  private runtimeUnsubscribe: (() => void) | null = null;

  private sessionSwitchRequestSeq = 0;

  private pendingStreamDeltas: RuntimeStreamDelta[] = [];

  private streamRafId: number | null = null;

  private cancelPendingStreamFrame(): void {
    this.pendingStreamDeltas = [];
    if (this.streamRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.streamRafId);
    }
    this.streamRafId = null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getState(): PaopaoState {
    return this.state;
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private setState(updater: StateUpdater): void {
    const nextState = updater(this.state);
    if (nextState === this.state) {
      return;
    }
    this.state = nextState;
    this.emit();
  }

  private resetStreamingState(nextState?: PaopaoState): PaopaoState {
    this.cancelPendingStreamFrame();
    const streamingState: StreamingPreviewState = {
      isStreaming: false,
      text: "",
      thought: "",
      toolName: null,
      toolArguments: ""
    };
    this.streamingPreview = streamingState;
    const target = nextState ?? this.state;
    return {
      ...target,
      streamingText: streamingState.text,
      streamingThought: streamingState.thought,
      streamingToolName: streamingState.toolName,
      streamingToolArguments: streamingState.toolArguments,
      isStreaming: streamingState.isStreaming
    };
  }

  private hydrateAppState(snapshot: AppStateSnapshot, appSettings = this.state.appSettings): void {
    const nextState = this.resetStreamingState({
      ...this.state,
      appSettings,
      bootstrapLoaded: true,
      sidebar: snapshot.sidebar,
      workspace: snapshot.workspace,
      session: snapshot.session,
      sessions: snapshot.sessions,
      tasks: snapshot.tasks,
      messages: snapshot.messages,
      skillLibrary: snapshot.skillLibrary,
      browserSession: snapshot.browserSession,
      busyLabel: null
    });
    this.state = nextState;
    this.emit();
  }

  private setError(errorText: string | null): void {
    this.setState((current) => ({
      ...current,
      errorText
    }));
  }

  private queueStreamDelta(delta: RuntimeStreamDelta): void {
    this.pendingStreamDeltas.push(delta);
    if (this.streamRafId !== null) {
      return;
    }

    const flush = () => {
      this.streamRafId = null;
      if (this.pendingStreamDeltas.length === 0) {
        return;
      }
      const batch = this.pendingStreamDeltas;
      this.pendingStreamDeltas = [];
      let nextStreamingState = this.streamingPreview;
      for (const item of batch) {
        nextStreamingState = applyStreamDeltaToState(nextStreamingState, item);
      }
      this.streamingPreview = nextStreamingState;
      this.setState((current) => ({
        ...current,
        streamingText: nextStreamingState.text,
        streamingThought: nextStreamingState.thought,
        streamingToolName: nextStreamingState.toolName,
        streamingToolArguments: nextStreamingState.toolArguments,
        isStreaming: nextStreamingState.isStreaming
      }));
    };

    if (typeof requestAnimationFrame === "function") {
      this.streamRafId = requestAnimationFrame(flush);
    } else {
      this.streamRafId = 1;
      queueMicrotask(flush);
    }
  }

  private handleRuntimeEvent = (event: RuntimeEvent): void => {
    this.setState((current) => {
      if (event.eventType === "workspace.updated") {
        const nextSidebar = updateSidebarSessions(current.sidebar, event.workspaceId, event.payload.sessions);
        const sidebar =
          nextSidebar.groups.length === 0
            ? current.sidebar
            : {
                ...nextSidebar,
                groups: nextSidebar.groups.map((group) =>
                  group.workspace.id === event.workspaceId
                    ? {
                        ...group,
                        workspace: event.payload.workspace,
                        currentSessionId: event.payload.currentSession.id
                      }
                    : group
                )
              };

        if (event.workspaceId !== current.workspace?.id) {
          return {
            ...current,
            sidebar
          };
        }

          return {
            ...this.resetStreamingState(current),
            sidebar,
            workspace: event.payload.workspace,
            session: event.payload.currentSession,
            sessions: event.payload.sessions,
            tasks: event.payload.tasks,
            skillLibrary: event.payload.skillLibrary,
            browserSession: event.payload.browserSession
          };
      }

      if (event.eventType === "session.created") {
        const sidebar = updateSidebarSessions(current.sidebar, event.workspaceId, event.payload.sessions);
        return event.workspaceId === current.workspace?.id
          ? {
              ...current,
              sidebar,
              sessions: event.payload.sessions,
              skillLibrary: event.payload.skillLibrary ?? current.skillLibrary,
              browserSession: event.payload.browserSession ?? current.browserSession
            }
          : {
              ...current,
              sidebar
            };
      }

      if (event.eventType === "session.updated") {
        const sidebar = updateSidebarSessionItem(current.sidebar, event.workspaceId, event.payload.session);
        const isCurrentSession = event.payload.session.id === current.session?.id;
        const nextSession = isCurrentSession ? event.payload.session : current.session;
        const nextSessions =
          event.workspaceId === current.workspace?.id
            ? current.sessions
                .map((item) => (item.id === event.payload.session.id ? event.payload.session : item))
                .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
            : current.sessions;

        const nextState: PaopaoState = {
          ...current,
          sidebar,
          session: nextSession,
          sessions: nextSessions
        };

        if (
          isCurrentSession &&
          ["idle", "waiting_user", "requires_action", "error"].includes(event.payload.session.status)
        ) {
          return this.resetStreamingState(nextState);
        }

        return nextState;
      }

      if (event.eventType === "session.selected") {
        if (event.workspaceId !== current.workspace?.id) {
          return current;
        }

        this.sessionSwitchRequestSeq += 1;
        return this.resetStreamingState({
          ...current,
          session: event.payload.session,
          sessions: event.payload.sessions,
          messages: event.payload.messages,
          skillLibrary: event.payload.skillLibrary,
          browserSession: event.payload.browserSession
        });
      }

      if (event.eventType === "task.updated") {
        if (event.workspaceId !== current.workspace?.id) {
          return current;
        }

        const existingIndex = current.tasks.findIndex((item) => item.id === event.payload.task.id);
        const tasks = shouldExposeTask(event.payload.task)
          ? (
              existingIndex === -1
                ? [event.payload.task, ...current.tasks].sort((left, right) =>
                    right.updatedAt.localeCompare(left.updatedAt)
                  )
                : current.tasks
                    .map((item, index) => (index === existingIndex ? event.payload.task : item))
                    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
            )
          : current.tasks.filter((item) => item.id !== event.payload.task.id);

        return {
          ...current,
          tasks
        };
      }

      if (event.eventType === "session.message.created" && event.payload.sessionId === current.session?.id) {
        const nextState = {
          ...current,
          messages: upsertMessage(current.messages, event.payload.message)
        };
        if (event.payload.message.role === "assistant" || event.payload.message.kind === "tool_use") {
          return this.resetStreamingState(nextState);
        }
        return nextState;
      }

      if (event.eventType === "skill.library.updated") {
        if (event.workspaceId !== null && event.workspaceId !== current.workspace?.id) {
          return current;
        }

        return {
          ...current,
          skillLibrary: event.payload.skillLibrary
        };
      }

      if (event.eventType === "mcp.servers.updated") {
        if (event.workspaceId !== null && event.workspaceId !== current.workspace?.id) {
          return current;
        }

        return {
          ...current,
          mcpServers: event.payload.mcpServers
        };
      }

      if (event.eventType === "browser.session.updated") {
        if (
          event.workspaceId !== current.workspace?.id ||
          event.payload.sessionId !== current.session?.id
        ) {
          return current;
        }

        return {
          ...current,
          browserSession: event.payload.browserSession
        };
      }

      if (event.eventType === "settings.updated") {
        return {
          ...current,
          appSettings: event.payload.appSettings
        };
      }

      if (event.eventType === "tool.approval.requested") {
        return {
          ...current,
          pendingToolApprovals: [
            ...current.pendingToolApprovals.filter((a) => a.approvalId !== event.payload.approvalId),
            {
              ...event.payload,
              workspaceId: event.workspaceId
            }
          ]
        };
      }

      if (event.eventType === "tool.approval.resolved") {
        return {
          ...current,
          pendingToolApprovals: current.pendingToolApprovals.filter(
            (a) => a.approvalId !== event.payload.approvalId
          )
        };
      }

      return current;
    });

    if (event.eventType === "session.stream.delta" && event.payload.sessionId === this.state.session?.id) {
      this.queueStreamDelta(event.payload.delta);
    }
  };

  ensureStarted(): void {
    if (!this.runtimeSubscriptionStarted) {
      this.runtimeSubscriptionStarted = true;
      this.runtimeUnsubscribe = window.paopao.onRuntimeEvent(this.handleRuntimeEvent);
    }

    if (this.bootstrapStarted) {
      return;
    }

    this.bootstrapStarted = true;
    void window.paopao
      .getAppSettings()
      .then((settings) => {
        this.setState((current) => ({
          ...current,
          appSettings: settings,
          appSettingsLoaded: true
        }));
      })
      .catch((error) => {
        this.setState((current) => ({
          ...current,
          appSettingsLoaded: true,
          errorText: error instanceof Error ? error.message : "Failed to load app settings."
        }));
      });

    void window.paopao
      .bootstrapApp()
      .then((snapshot) => {
        this.hydrateAppState(snapshot);
      })
      .catch((error) => {
        this.setState((current) => ({
          ...current,
          bootstrapLoaded: true,
          errorText: error instanceof Error ? error.message : "Failed to bootstrap app."
        }));
      });
  }

  dispose(): void {
    this.runtimeUnsubscribe?.();
    this.runtimeUnsubscribe = null;
    this.runtimeSubscriptionStarted = false;
  }

  readonly actions = {
    openWorkspace: async (rootPath?: string): Promise<void> => {
      const requestSeq = ++this.sessionSwitchRequestSeq;
      this.setState((current) => ({
        ...current,
        busyLabel: "Opening workspace...",
        errorText: null
      }));

      try {
        const result = await window.paopao.openWorkspace(rootPath);
        if (requestSeq !== this.sessionSwitchRequestSeq) {
          return;
        }
        if (result) {
          this.hydrateAppState(result);
        } else {
          this.setState((current) => ({
            ...current,
            busyLabel: null
          }));
        }
      } catch (error) {
        if (requestSeq !== this.sessionSwitchRequestSeq) {
          return;
        }
        this.setState((current) => ({
          ...current,
          busyLabel: null,
          errorText: error instanceof Error ? error.message : "Failed to open workspace."
        }));
      }
    },
    createWorkspace: async (input: CreateWorkspaceInput = {}): Promise<void> => {
      const requestSeq = ++this.sessionSwitchRequestSeq;
      this.setError(null);
      try {
        const result = await window.paopao.createWorkspace(input);
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.hydrateAppState(result);
        }
      } catch (error) {
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.setError(error instanceof Error ? error.message : "Failed to create workspace.");
        }
      }
    },
    addWorkspaceFolders: async (workspaceId: string, folderPaths: string[] = []): Promise<void> => {
      this.setError(null);
      try {
        const result = await window.paopao.addWorkspaceFolders({ workspaceId, folderPaths });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to add folders.");
      }
    },
    removeWorkspaceFolder: async (workspaceId: string, folderId: string): Promise<void> => {
      this.setError(null);
      try {
        const result = await window.paopao.removeWorkspaceFolder({ workspaceId, folderId });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to remove folder.");
      }
    },
    setWorkspaceDefaultFolder: async (workspaceId: string, folderId: string): Promise<void> => {
      this.setError(null);
      try {
        const result = await window.paopao.setWorkspaceDefaultFolder({ workspaceId, folderId });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to set default folder.");
      }
    },
    renameWorkspace: async (workspaceId: string, name: string): Promise<void> => {
      this.setError(null);
      try {
        const result = await window.paopao.renameWorkspace({ workspaceId, name });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to rename workspace.");
      }
    },
    sendMessage: async (
      draft: string,
      attachments: PendingAttachmentInput[] = []
    ): Promise<void> => {
      const current = this.state;
      if (!current.workspace || !current.session || (!draft.trim() && attachments.length === 0)) {
        return;
      }

      this.setError(null);

      try {
        if (current.session.status === "waiting_user") {
          await window.paopao.continueSession({
            workspaceId: current.workspace.id,
            sessionId: current.session.id,
            content: draft,
            attachments
          });
          return;
        }

        await window.paopao.sendMessage({
          workspaceId: current.workspace.id,
          sessionId: current.session.id,
          content: draft,
          attachments
        });
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to send message.");
        throw error;
      }
    },
    openAttachment: async (input: { workspaceId: string; sessionId: string; assetId: string }): Promise<void> => {
      this.setError(null);

      try {
        await window.paopao.openAttachment(input);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to open attachment.");
      }
    },
    saveAttachment: async (input: { workspaceId: string; sessionId: string; assetId: string }): Promise<void> => {
      this.setError(null);

      try {
        await window.paopao.saveAttachment(input);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to save attachment.");
      }
    },
    createSession: async (workspaceId?: string): Promise<void> => {
      const targetWorkspaceId = workspaceId ?? this.state.workspace?.id ?? null;
      if (!targetWorkspaceId) {
        return;
      }

      const requestSeq = ++this.sessionSwitchRequestSeq;
      this.setError(null);

      try {
        const result = await window.paopao.createSession({
          workspaceId: targetWorkspaceId
        });
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.hydrateAppState(result);
        }
      } catch (error) {
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.setError(error instanceof Error ? error.message : "Failed to create session.");
        }
      }
    },
    selectSession: async (workspaceId: string, sessionId: string): Promise<void> => {
      const requestSeq = ++this.sessionSwitchRequestSeq;
      this.setError(null);

      try {
        const result = await window.paopao.selectSession({
          workspaceId,
          sessionId
        });
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.hydrateAppState(result);
        }
      } catch (error) {
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.setError(error instanceof Error ? error.message : "Failed to switch session.");
        }
      }
    },
    updateSessionModel: async (
      workspaceId: string,
      sessionId: string,
      modelId: string,
      thinkingEffort: ThinkingEffort | null
    ): Promise<void> => {
      this.setError(null);

      try {
        const result = await window.paopao.updateSessionModel({
          workspaceId,
          sessionId,
          modelId,
          thinkingEffort
        });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to switch model.");
        throw error;
      }
    },
    renameSession: async (workspaceId: string, sessionId: string, title: string): Promise<void> => {
      this.setError(null);

      try {
        const result = await window.paopao.renameSession({
          workspaceId,
          sessionId,
          title
        });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to rename session.");
        throw error;
      }
    },
    deleteSession: async (workspaceId: string, sessionId: string): Promise<void> => {
      const requestSeq = ++this.sessionSwitchRequestSeq;
      this.setError(null);

      try {
        const result = await window.paopao.deleteSession({
          workspaceId,
          sessionId
        });
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.hydrateAppState(result);
        }
      } catch (error) {
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.setError(error instanceof Error ? error.message : "Failed to delete session.");
        }
        throw error;
      }
    },
    cancelSession: async (workspaceId: string, sessionId: string): Promise<void> => {
      this.setError(null);

      try {
        const result = await window.paopao.cancelSession({
          workspaceId,
          sessionId,
          reason: "Stopped by user."
        });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to stop session.");
        throw error;
      }
    },
    resolveToolApproval: async (
      workspaceId: string,
      sessionId: string,
      approvalId: string,
      decision: "approve_once" | "approve_session" | "deny"
    ): Promise<void> => {
      await window.paopao.resolveToolApproval({
        workspaceId,
        sessionId,
        approvalId,
        decision
      });
    },
    truncateSessionAndRetry: async (
      workspaceId: string,
      sessionId: string,
      upToSequenceNo: number,
      newPrompt?: string,
      attachments?: PendingAttachmentInput[]
    ): Promise<void> => {
      const current = this.state;
      if (
        current.session?.id === sessionId &&
        ["resuming", "querying_model", "executing_tool", "compacting", "retrying"].includes(
          current.session.status
        )
      ) {
        const runningError = new Error("当前会话正在执行中，请等待完成或先终止后再操作。");
        this.setError(runningError.message);
        throw runningError;
      }

      const previousMessages =
        current.session?.id === sessionId ? current.messages : null;
      this.setError(null);

      this.setState((state) => {
        if (state.session?.id !== sessionId) {
          return state;
        }
        return this.resetStreamingState({
          ...state,
          messages: state.messages.filter((m) => m.sequenceNo <= upToSequenceNo)
        });
      });

      try {
        await window.paopao.truncateSession({
          workspaceId,
          sessionId,
          upToSequenceNo,
          newPrompt,
          attachments
        });
      } catch (error) {
        // Re-sync from runtime disk state so partial truncation + failed resend never diverges UI from disk.
        try {
          const snapshot = await window.paopao.selectSession({
            workspaceId,
            sessionId
          });
          if (this.state.session?.id === sessionId) {
            this.hydrateAppState(snapshot);
          }
        } catch {
          if (previousMessages) {
            this.setState((state) => {
              if (state.session?.id !== sessionId) {
                return state;
              }
              return {
                ...state,
                messages: previousMessages
              };
            });
          }
        }
        this.setError(error instanceof Error ? error.message : "Failed to retry message.");
        throw error;
      }
    },
    closeWorkspace: async (workspaceId: string): Promise<void> => {
      const requestSeq = ++this.sessionSwitchRequestSeq;
      this.setError(null);

      try {
        const result = await window.paopao.closeWorkspace({ workspaceId });
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.hydrateAppState(result);
        }
      } catch (error) {
        if (requestSeq === this.sessionSwitchRequestSeq) {
          this.setError(error instanceof Error ? error.message : "Failed to close workspace.");
        }
      }
    },
    openWorkspaceInFinder: async (workspaceId: string, folderPath?: string): Promise<void> => {
      this.setError(null);

      try {
        await window.paopao.openWorkspaceInFinder({ workspaceId, folderPath });
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to open workspace in Finder.");
      }
    },
    reorderWorkspaces: async (workspaceIds: string[]): Promise<void> => {
      this.setError(null);

      try {
        const result = await window.paopao.reorderWorkspaces({ workspaceIds });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to reorder workspaces.");
      }
    },
    setWorkspaceCollapsed: async (workspaceId: string, isCollapsed: boolean): Promise<void> => {
      this.setError(null);

      try {
        const result = await window.paopao.setWorkspaceCollapsed({ workspaceId, isCollapsed });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to update workspace state.");
      }
    },
    setWorkspaceOverflowExpanded: async (
      workspaceId: string,
      isOverflowExpanded: boolean
    ): Promise<void> => {
      this.setError(null);

      try {
        const result = await window.paopao.setWorkspaceOverflowExpanded({
          workspaceId,
          isOverflowExpanded
        });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to update session list state.");
      }
    },
    setWorkspaceSessionListMode: async (
      workspaceId: string,
      sessionListMode: "default" | "automation"
    ): Promise<void> => {
      this.setError(null);

      try {
        const result = await window.paopao.setWorkspaceSessionListMode({
          workspaceId,
          sessionListMode
        });
        this.hydrateAppState(result);
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to update session list mode.");
      }
    },
    updateAppSettings: async (input: Partial<AppSettings>): Promise<void> => {
      this.setError(null);

      try {
        const nextSettings = await window.paopao.updateAppSettings(input);
        this.setState((current) => ({
          ...current,
          appSettings: nextSettings
        }));
      } catch (error) {
        this.setError(error instanceof Error ? error.message : "Failed to update app settings.");
        throw error;
      }
    },
    reloadSkills: async (workspaceId?: string): Promise<void> => {
      this.setState((current) => ({
        ...current,
        busyLabel: "Reloading skills...",
        errorText: null
      }));

      try {
        const snapshot = await window.paopao.reloadSkills(workspaceId ? { workspaceId } : {});
        this.hydrateAppState(snapshot);
      } catch (error) {
        this.setState((current) => ({
          ...current,
          busyLabel: null,
          errorText: error instanceof Error ? error.message : "Failed to reload skills."
        }));
      }
    },
    importSkill: async (input: {
      scope?: "user";
      workspaceId?: string;
      sourcePath?: string;
    }): Promise<void> => {
      this.setState((current) => ({
        ...current,
        busyLabel: "Importing global skill...",
        errorText: null
      }));

      try {
        const snapshot = await window.paopao.importSkill(input);
        this.hydrateAppState(snapshot);
      } catch (error) {
        this.setState((current) => ({
          ...current,
          busyLabel: null,
          errorText: error instanceof Error ? error.message : "Failed to import skill."
        }));
      }
    },
    exportSkill: async (input: {
      skillId: string;
      workspaceId?: string;
      destinationPath?: string;
    }): Promise<void> => {
      this.setState((current) => ({
        ...current,
        busyLabel: "Exporting skill...",
        errorText: null
      }));

      try {
        const snapshot = await window.paopao.exportSkill(input);
        this.hydrateAppState(snapshot);
      } catch (error) {
        this.setState((current) => ({
          ...current,
          busyLabel: null,
          errorText: error instanceof Error ? error.message : "Failed to export skill."
        }));
      }
    },
    refreshMcpServers: async (workspaceId?: string | null): Promise<McpServersSnapshot | null> => {
      const targetWorkspaceId = workspaceId !== undefined ? workspaceId : (this.state.workspace?.id ?? null);
      this.setState((current) => ({
        ...current,
        mcpLoading: true,
        errorText: null
      }));
      try {
        const snapshot = await window.paopao.getMcpServers(targetWorkspaceId);
        this.setState((current) => {
          if ((current.workspace?.id ?? null) !== targetWorkspaceId) {
            return { ...current, mcpLoading: false };
          }
          return {
            ...current,
            mcpServers: snapshot,
            mcpLoading: false
          };
        });
        return snapshot;
      } catch (error) {
        this.setState((current) => ({
          ...current,
          mcpLoading: false,
          errorText: error instanceof Error ? error.message : "Failed to load MCP servers."
        }));
        return null;
      }
    },
    upsertMcpServer: async (input: UpsertMcpServerInput): Promise<McpServersSnapshot> => {
      return this.runMcpSnapshotAction(
        () => window.paopao.upsertMcpServer(input),
        "Failed to save MCP server.",
        true
      );
    },
    deleteMcpServer: async (input: McpServerActionInput): Promise<McpServersSnapshot> => {
      return this.runMcpSnapshotAction(
        () => window.paopao.deleteMcpServer(input),
        "Failed to delete MCP server.",
        true
      );
    },
    toggleMcpServer: async (input: ToggleMcpServerInput): Promise<McpServersSnapshot> => {
      return this.runMcpSnapshotAction(
        () => window.paopao.toggleMcpServer(input),
        "Failed to toggle MCP server.",
        false
      );
    },
    trustMcpServer: async (input: McpServerActionInput): Promise<McpServersSnapshot> => {
      return this.runMcpSnapshotAction(
        () => window.paopao.trustMcpServer(input),
        "Failed to trust MCP server.",
        false
      );
    },
    authenticateMcpServer: async (input: McpServerActionInput): Promise<McpServersSnapshot> => {
      // 浏览器登录可能持续数十秒，不置全局 mcpLoading，避免阻塞其他 MCP 卡片操作
      return this.runMcpSnapshotAction(
        () => window.paopao.authenticateMcpServer(input),
        "Failed to authenticate MCP server.",
        false
      );
    },
    clearMcpServerAuth: async (input: McpServerActionInput): Promise<McpServersSnapshot> => {
      return this.runMcpSnapshotAction(
        () => window.paopao.clearMcpServerAuth(input),
        "Failed to clear MCP server auth.",
        false
      );
    },
    reloadMcpServer: async (input: McpServerActionInput): Promise<McpServersSnapshot> => {
      return this.runMcpSnapshotAction(
        () => window.paopao.reloadMcpServer(input),
        "Failed to reload MCP server.",
        false
      );
    },
    reloadAllMcpServers: async (workspaceId?: string | null): Promise<McpServersSnapshot> => {
      const targetWorkspaceId = workspaceId !== undefined ? workspaceId : (this.state.workspace?.id ?? null);
      return this.runMcpSnapshotAction(
        () => window.paopao.reloadAllMcpServers(targetWorkspaceId),
        "Failed to reload MCP servers.",
        true
      );
    },
    importMcpServersJson: async (input: ImportMcpServersJsonInput): Promise<McpServersSnapshot> => {
      return this.runMcpSnapshotAction(
        () => window.paopao.importMcpServersJson(input),
        "Failed to import MCP servers JSON.",
        true
      );
    }
  };

  private async runMcpSnapshotAction(
    task: () => Promise<McpServersSnapshot>,
    fallbackError: string,
    useGlobalLoading: boolean
  ): Promise<McpServersSnapshot> {
    if (useGlobalLoading) {
      this.setState((current) => ({ ...current, mcpLoading: true, errorText: null }));
    } else {
      this.setState((current) => ({ ...current, errorText: null }));
    }
    try {
      const snapshot = await task();
      this.setState((current) => {
        const currentWorkspaceId = current.workspace?.id ?? null;
        const snapshotMatchesWorkspace = (snapshot.workspaceId ?? null) === currentWorkspaceId;
        return {
          ...current,
          ...(snapshotMatchesWorkspace ? { mcpServers: snapshot } : {}),
          ...(useGlobalLoading ? { mcpLoading: false } : {})
        };
      });
      return snapshot;
    } catch (error) {
      this.setState((current) => ({
        ...current,
        ...(useGlobalLoading ? { mcpLoading: false } : {}),
        errorText: error instanceof Error ? error.message : fallbackError
      }));
      throw error;
    }
  }
}

export const paopaoStore = new PaopaoStore();

export function usePaopaoBootstrap(): void {
  useEffect(() => {
    paopaoStore.ensureStarted();
    return () => {
      // Keep the store alive across React StrictMode remounts in development.
    };
  }, []);
}

export function usePaopaoSelector<T>(selector: (state: PaopaoState) => T): T {
  return useSyncExternalStore(
    paopaoStore.subscribe,
    () => selector(paopaoStore.getState()),
    () => selector(paopaoStore.getState())
  );
}

export function usePaopaoActions() {
  return paopaoStore.actions;
}

export const selectCurrentSessionTasks = (() => {
  let previousTasks: TaskSnapshot[] | null = null;
  let previousSessionId: string | null = null;
  let previousResult: TaskSnapshot[] = [];

  return (state: PaopaoState): TaskSnapshot[] => {
    const sessionId = state.session?.id ?? null;
    if (previousTasks === state.tasks && previousSessionId === sessionId) {
      return previousResult;
    }

    previousTasks = state.tasks;
    previousSessionId = sessionId;
    previousResult = sessionId
      ? state.tasks.filter((task) => isTaskRelatedToSession(task, sessionId))
      : [];
    return previousResult;
  };
})();

export function selectDisabled(state: PaopaoState): boolean {
  const disabledStatuses = new Set([
    "resuming",
    "querying_model",
    "executing_tool",
    "compacting",
    "retrying"
  ]);

  return !state.workspace || !state.session || disabledStatuses.has(state.session.status) || !!state.busyLabel;
}
