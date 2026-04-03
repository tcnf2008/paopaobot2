import { useEffect, useState } from "react";
import { toast } from "sonner";
import type {
  OpenWorkspaceResult,
  RuntimeEvent,
  SessionSnapshot,
  TranscriptMessageSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";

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
  const [messages, setMessages] = useState<TranscriptMessageSnapshot[]>([]);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (errorText) {
      toast.error(errorText);
    }
  }, [errorText]);

  function hydrateWorkspace(result: OpenWorkspaceResult): void {
    setWorkspace(result.workspace);
    setSession(result.currentSession);
    setSessions(result.sessions);
    setMessages(result.messages);
  }

  useEffect(() => {
    const unsubscribe = window.paopao.onRuntimeEvent((event: RuntimeEvent) => {
      if (event.eventType === "workspace.updated") {
        setWorkspace(event.payload.workspace);
        setSession(event.payload.currentSession);
        setSessions(event.payload.sessions);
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
        return;
      }

      if (event.eventType === "session.message.created" && event.payload.sessionId === session?.id) {
        setMessages((current) => upsertMessage(current, event.payload.message));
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

  const disabled = !workspace || !session || session.status === "running" || !!busyLabel;

  return {
    workspace,
    session,
    sessions,
    messages,
    busyLabel,
    errorText,
    disabled,
    handleWorkspaceOpen,
    handleSendMessage,
    handleCreateSession,
    handleSelectSession
  };
}
