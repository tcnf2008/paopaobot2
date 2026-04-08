import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type AppSettings,
  type AppStateSnapshot,
  isSimulatedToolCallText,
  sanitizeAssistantTextForDisplay,
  type RuntimeEvent,
  type RuntimeStreamDelta,
  type SessionSnapshot,
  type SidebarSnapshot,
  type TaskSnapshot,
  type TranscriptMessageSnapshot,
  type WorkspaceSnapshot
} from "@paopao/shared";

type StreamingPreviewState = {
  isStreaming: boolean;
  text: string;
  toolName: string | null;
  toolArguments: string;
};

function normalizeStreamingPreview(state: StreamingPreviewState): StreamingPreviewState {
  const toolName = state.toolName;
  const toolArguments = state.toolArguments;
  const text = isSimulatedToolCallText(state.text)
    ? ""
    : sanitizeAssistantTextForDisplay(state.text, Boolean(toolName)) ?? "";

  return {
    isStreaming: state.isStreaming,
    text,
    toolName,
    toolArguments
  };
}

function applyBlockSnapshot(delta: Extract<RuntimeStreamDelta, { type: "block_snapshot" }>): StreamingPreviewState {
  const text = delta.blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  const latestToolCall = [...delta.blocks]
    .reverse()
    .find((block) => block.type === "tool_call");

  return normalizeStreamingPreview({
    isStreaming: true,
    text,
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
    ...current,
    isStreaming: false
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

export function usePaopaoRuntime() {
  const [appSettings, setAppSettings] = useState<AppSettings>({
    accessPermission: "workspace_only"
  });
  const [sidebar, setSidebar] = useState<SidebarSnapshot>({
    groups: [],
    activeWorkspaceId: null,
    activeSessionId: null
  });
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot | null>(null);
  const [session, setSession] = useState<SessionSnapshot | null>(null);
  const [sessions, setSessions] = useState<SessionSnapshot[]>([]);
  const [tasks, setTasks] = useState<TaskSnapshot[]>([]);
  const [messages, setMessages] = useState<TranscriptMessageSnapshot[]>([]);
  const [streamingText, setStreamingText] = useState("");
  const [streamingToolName, setStreamingToolName] = useState<string | null>(null);
  const [streamingToolArguments, setStreamingToolArguments] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const streamingPreviewRef = useRef<StreamingPreviewState>({
    isStreaming: false,
    text: "",
    toolName: null,
    toolArguments: ""
  });

  function resetStreamingState(): void {
    const nextState: StreamingPreviewState = {
      isStreaming: false,
      text: "",
      toolName: null,
      toolArguments: ""
    };
    streamingPreviewRef.current = nextState;
    setStreamingText(nextState.text);
    setStreamingToolName(nextState.toolName);
    setStreamingToolArguments(nextState.toolArguments);
    setIsStreaming(nextState.isStreaming);
  }

  function hydrateAppState(snapshot: AppStateSnapshot): void {
    setSidebar(snapshot.sidebar);
    setWorkspace(snapshot.workspace);
    setSession(snapshot.session);
    setSessions(snapshot.sessions);
    setTasks(snapshot.tasks);
    setMessages(snapshot.messages);
    resetStreamingState();
  }

  function applyStreamDelta(delta: RuntimeStreamDelta): void {
    const nextState = applyStreamDeltaToState(streamingPreviewRef.current, delta);
    streamingPreviewRef.current = nextState;
    setStreamingText(nextState.text);
    setStreamingToolName(nextState.toolName);
    setStreamingToolArguments(nextState.toolArguments);
    setIsStreaming(nextState.isStreaming);
  }

  useEffect(() => {
    void Promise.all([window.paopao.getAppSettings(), window.paopao.bootstrapApp()])
      .then(([settings, snapshot]) => {
        setAppSettings(settings);
        hydrateAppState(snapshot);
      })
      .catch((error) => {
        setErrorText(error instanceof Error ? error.message : "Failed to bootstrap app.");
      });
  }, []);

  useEffect(() => {
    if (errorText) {
      toast.error(errorText);
    }
  }, [errorText]);

  useEffect(() => {
    const unsubscribe = window.paopao.onRuntimeEvent((event: RuntimeEvent) => {
      if (event.eventType === "workspace.updated") {
        setSidebar((current) =>
          updateSidebarSessions(current, event.workspaceId, event.payload.sessions).groups.length === 0
            ? current
            : {
                ...updateSidebarSessions(current, event.workspaceId, event.payload.sessions),
                groups: updateSidebarSessions(current, event.workspaceId, event.payload.sessions).groups.map((group) =>
                  group.workspace.id === event.workspaceId
                    ? {
                        ...group,
                        workspace: event.payload.workspace,
                        currentSessionId: event.payload.currentSession.id
                      }
                    : group
                )
              }
        );
        if (event.workspaceId === workspace?.id) {
          setWorkspace(event.payload.workspace);
          setSession(event.payload.currentSession);
          setSessions(event.payload.sessions);
          setTasks(event.payload.tasks);
        }
        return;
      }

      if (event.eventType === "session.created") {
        setSidebar((current) => updateSidebarSessions(current, event.workspaceId, event.payload.sessions));
        if (event.workspaceId === workspace?.id) {
          setSessions(event.payload.sessions);
        }
        return;
      }

      if (event.eventType === "session.updated") {
        setSidebar((current) => updateSidebarSessionItem(current, event.workspaceId, event.payload.session));
        if (event.payload.session.id === session?.id) {
          setSession(event.payload.session);
        }
        if (event.workspaceId === workspace?.id) {
          setSessions((current) =>
            current
              .map((item) => (item.id === event.payload.session.id ? event.payload.session : item))
              .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          );
        }
        return;
      }

      if (event.eventType === "session.selected") {
        if (event.workspaceId === workspace?.id) {
          setSession(event.payload.session);
          setSessions(event.payload.sessions);
          setMessages(event.payload.messages);
          resetStreamingState();
        }
        return;
      }

      if (event.eventType === "task.updated") {
        if (event.workspaceId !== workspace?.id) {
          return;
        }

        setTasks((current) => {
          const existingIndex = current.findIndex((item) => item.id === event.payload.task.id);
          if (existingIndex === -1) {
            return [event.payload.task, ...current].sort((left, right) =>
              right.updatedAt.localeCompare(left.updatedAt)
            );
          }

          return current
            .map((item, index) => (index === existingIndex ? event.payload.task : item))
            .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
        });
        return;
      }

      if (event.eventType === "session.message.created" && event.payload.sessionId === session?.id) {
        setMessages((current) => upsertMessage(current, event.payload.message));
        if (event.payload.message.role === "assistant" || event.payload.message.kind === "tool_use") {
          resetStreamingState();
        }
        return;
      }

      if (event.eventType === "session.stream.delta" && event.payload.sessionId === session?.id) {
        applyStreamDelta(event.payload.delta);
      }
    });

    return unsubscribe;
  }, [session?.id, workspace?.id]);

  async function handleWorkspaceOpen(rootPath?: string): Promise<void> {
    setBusyLabel("Opening workspace...");
    setErrorText(null);

    try {
      const result = await window.paopao.openWorkspace(rootPath);
      if (result) {
        hydrateAppState(result);
      }
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to open workspace.");
    } finally {
      setBusyLabel(null);
    }
  }

  async function handleSendMessage(draft: string): Promise<void> {
    if (!workspace || !session || !draft.trim()) {
      return;
    }

    setErrorText(null);

    try {
      if (session.status === "waiting_user") {
        await window.paopao.continueSession({
          workspaceId: workspace.id,
          sessionId: session.id,
          content: draft
        });
        return;
      }

      await window.paopao.sendMessage({
        workspaceId: workspace.id,
        sessionId: session.id,
        content: draft
      });
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to send message.");
    }
  }

  async function handleCreateSession(workspaceId?: string): Promise<void> {
    const targetWorkspaceId = workspaceId ?? workspace?.id ?? null;
    if (!targetWorkspaceId) {
      return;
    }

    setErrorText(null);

    try {
      const result = await window.paopao.createSession({
        workspaceId: targetWorkspaceId,
        parentSessionId: targetWorkspaceId === workspace?.id ? session?.id ?? null : null
      });
      hydrateAppState(result);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to create session.");
    }
  }

  async function handleSelectSession(workspaceId: string, sessionId: string): Promise<void> {
    setErrorText(null);

    try {
      const result = await window.paopao.selectSession({
        workspaceId,
        sessionId
      });
      hydrateAppState(result);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to switch session.");
    }
  }

  async function handleDeleteSession(workspaceId: string, sessionId: string): Promise<void> {
    setErrorText(null);

    try {
      const result = await window.paopao.deleteSession({
        workspaceId,
        sessionId
      });
      hydrateAppState(result);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to delete session.");
      throw error;
    }
  }

  async function handleCancelSession(workspaceId: string, sessionId: string): Promise<void> {
    setErrorText(null);

    try {
      const result = await window.paopao.cancelSession({
        workspaceId,
        sessionId,
        reason: "Stopped by user."
      });
      hydrateAppState(result);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to stop session.");
      throw error;
    }
  }

  async function handleCloseWorkspace(workspaceId: string): Promise<void> {
    setErrorText(null);

    try {
      const result = await window.paopao.closeWorkspace({ workspaceId });
      hydrateAppState(result);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to close workspace.");
    }
  }

  async function handleOpenWorkspaceInFinder(workspaceId: string): Promise<void> {
    setErrorText(null);

    try {
      await window.paopao.openWorkspaceInFinder({ workspaceId });
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to open workspace in Finder.");
    }
  }

  async function handleReorderWorkspaces(workspaceIds: string[]): Promise<void> {
    setErrorText(null);

    try {
      const result = await window.paopao.reorderWorkspaces({ workspaceIds });
      hydrateAppState(result);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to reorder workspaces.");
    }
  }

  async function handleSetWorkspaceCollapsed(workspaceId: string, isCollapsed: boolean): Promise<void> {
    setErrorText(null);

    try {
      const result = await window.paopao.setWorkspaceCollapsed({ workspaceId, isCollapsed });
      hydrateAppState(result);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to update workspace state.");
    }
  }

  async function handleSetWorkspaceOverflowExpanded(
    workspaceId: string,
    isOverflowExpanded: boolean
  ): Promise<void> {
    setErrorText(null);

    try {
      const result = await window.paopao.setWorkspaceOverflowExpanded({
        workspaceId,
        isOverflowExpanded
      });
      hydrateAppState(result);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to update session list state.");
    }
  }

  async function handleUpdateAppSettings(input: Partial<AppSettings>): Promise<void> {
    setErrorText(null);

    try {
      const nextSettings = await window.paopao.updateAppSettings(input);
      setAppSettings(nextSettings);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to update app settings.");
      throw error;
    }
  }

  const disabledStatuses = new Set([
    "resuming",
    "querying_model",
    "executing_tool",
    "compacting",
    "retrying"
  ]);
  const disabled = !workspace || !session || disabledStatuses.has(session.status) || !!busyLabel;

  return {
    appSettings,
    sidebar,
    workspace,
    session,
    sessions,
    tasks,
    messages,
    streamingText,
    streamingToolName,
    streamingToolArguments,
    isStreaming,
    busyLabel,
    errorText,
    disabled,
    handleWorkspaceOpen,
    handleSendMessage,
    handleCreateSession,
    handleSelectSession,
    handleDeleteSession,
    handleCancelSession,
    handleCloseWorkspace,
    handleOpenWorkspaceInFinder,
    handleReorderWorkspaces,
    handleSetWorkspaceCollapsed,
    handleSetWorkspaceOverflowExpanded,
    handleUpdateAppSettings
  };
}
