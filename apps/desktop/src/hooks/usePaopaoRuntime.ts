import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  containsToolCallMarkup,
  parseTextualToolCallMarkup,
  parseToolArgumentsFromText,
  parseToolNameFromText,
  sanitizeAssistantTextForDisplay,
  type OpenWorkspaceResult,
  type RuntimeEvent,
  type RuntimeStreamDelta,
  type SessionSnapshot,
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
  const parsedToolCall = parseTextualToolCallMarkup(state.text);
  const parsedToolName = parseToolNameFromText(state.text);
  const parsedArguments = parseToolArgumentsFromText(state.text);
  const hasToolCallMarkup = containsToolCallMarkup(state.text);
  const toolName = state.toolName ?? parsedToolCall?.toolName ?? parsedToolName;
  const toolArguments = parsedToolCall
    ? JSON.stringify(parsedToolCall.arguments)
    : parsedArguments
      ? JSON.stringify(parsedArguments)
      : state.toolArguments;
  const text =
    sanitizeAssistantTextForDisplay(state.text, Boolean(toolName) || hasToolCallMarkup) ?? "";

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

export function usePaopaoRuntime() {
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

  useEffect(() => {
    if (errorText) {
      toast.error(errorText);
    }
  }, [errorText]);

  function hydrateWorkspace(result: OpenWorkspaceResult): void {
    setWorkspace(result.workspace);
    setSession(result.currentSession);
    setSessions(result.sessions);
    setTasks(result.tasks);
    setMessages(result.messages);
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
    const unsubscribe = window.paopao.onRuntimeEvent((event: RuntimeEvent) => {
      if (event.eventType === "workspace.updated") {
        setWorkspace(event.payload.workspace);
        setSession(event.payload.currentSession);
        setSessions(event.payload.sessions);
        setTasks(event.payload.tasks);
        return;
      }

      if (event.eventType === "session.created") {
        setSessions(event.payload.sessions);
        return;
      }

      if (event.eventType === "session.updated") {
        setSessions((current) =>
          current.map((item) => (item.id === event.payload.session.id ? event.payload.session : item))
        );
        if (event.payload.session.id === session?.id) {
          setSession(event.payload.session);
        }
        return;
      }

      if (event.eventType === "session.selected") {
        setSession(event.payload.session);
        setSessions(event.payload.sessions);
        setMessages(event.payload.messages);
        resetStreamingState();
        return;
      }

      if (event.eventType === "task.updated") {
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
  }, [session?.id]);

  async function handleWorkspaceOpen(rootPath?: string): Promise<void> {
    setBusyLabel("Opening workspace...");
    setErrorText(null);

    try {
      const result = await window.paopao.openWorkspace(rootPath);
      if (result) {
        hydrateWorkspace(result);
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

  async function handleCreateSession(): Promise<void> {
    if (!workspace) {
      return;
    }

    setErrorText(null);

    try {
      const result = await window.paopao.createSession({
        workspaceId: workspace.id,
        parentSessionId: session?.id ?? null
      });
      setSession(result.session);
      setSessions(result.sessions);
      setMessages(result.messages);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to create session.");
    }
  }

  async function handleSelectSession(sessionId: string): Promise<void> {
    if (!workspace) {
      return;
    }

    setErrorText(null);

    try {
      const result = await window.paopao.selectSession({
        workspaceId: workspace.id,
        sessionId
      });
      setSession(result.session);
      setSessions(result.sessions);
      setMessages(result.messages);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to switch session.");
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
    handleSelectSession
  };
}
