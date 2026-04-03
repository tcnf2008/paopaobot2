import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  ConversationMessageSnapshot,
  ConversationSnapshot,
  OpenWorkspaceResult,
  RuntimeEvent,
  TaskDetailSnapshot,
  TaskSummary,
  WorkspaceSnapshot
} from "@paopao/shared";

function upsertById<T extends { id: string }>(items: T[], nextItem: T): T[] {
  const existingIndex = items.findIndex((item) => item.id === nextItem.id);

  if (existingIndex === -1) {
    return [nextItem, ...items];
  }

  return items.map((item, index) => (index === existingIndex ? nextItem : item));
}

function upsertMessage(
  items: ConversationMessageSnapshot[],
  nextItem: ConversationMessageSnapshot
): ConversationMessageSnapshot[] {
  const existingIndex = items.findIndex((item) => item.id === nextItem.id);

  if (existingIndex === -1) {
    return [...items, nextItem].sort((left, right) => left.sequenceNo - right.sequenceNo);
  }

  return items.map((item, index) => (index === existingIndex ? nextItem : item));
}

export function usePaopaoRuntime() {
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot | null>(null);
  const [conversation, setConversation] = useState<ConversationSnapshot | null>(null);
  const [messages, setMessages] = useState<ConversationMessageSnapshot[]>([]);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskDetailSnapshot | null>(null);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const selectedTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    selectedTaskIdRef.current = selectedTaskId;
  }, [selectedTaskId]);

  useEffect(() => {
    if (errorText) {
      toast.error(errorText);
    }
  }, [errorText]);

  async function refreshTaskDetail(taskId: string): Promise<void> {
    const nextDetail = await window.paopao.getTaskDetail({ taskId });
    setTaskDetail(nextDetail);
  }

  async function handleWorkspaceOpen(rootPath?: string): Promise<void> {
    setBusyLabel("Opening workspace...");
    setErrorText(null);

    try {
      const result = await window.paopao.openWorkspace(rootPath);
      if (!result) {
        return;
      }

      hydrateWorkspace(result);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to open workspace.");
    } finally {
      setBusyLabel(null);
    }
  }

  function hydrateWorkspace(result: OpenWorkspaceResult): void {
    setWorkspace(result.workspace);
    setConversation(result.conversation);
    setMessages(result.messages);
    setTasks(result.tasks);

    if (result.tasks.length > 0) {
      const nextTaskId = result.tasks[0].id;
      setSelectedTaskId(nextTaskId);
      void refreshTaskDetail(nextTaskId);
    } else {
      setSelectedTaskId(null);
      setTaskDetail(null);
    }
  }

  useEffect(() => {
    const unsubscribe = window.paopao.onRuntimeEvent((event: RuntimeEvent) => {
      if (event.eventType === "workspace.updated") {
        setWorkspace(event.payload.workspace);
        setConversation(event.payload.conversation);
        return;
      }

      if (event.eventType === "conversation.message.created") {
        if (event.payload.message.conversationId === conversation?.id) {
          setMessages((current) => upsertMessage(current, event.payload.message));
        }
        return;
      }

      if (event.eventType === "task.created" || event.eventType === "task.updated") {
        setTasks((current) =>
          upsertById(current, event.payload.task).sort((left, right) =>
            right.updatedAt.localeCompare(left.updatedAt)
          )
        );

        if (event.eventType === "task.created") {
          setSelectedTaskId(event.payload.task.id);
          void refreshTaskDetail(event.payload.task.id);
        } else if (selectedTaskIdRef.current === event.payload.task.id) {
          void refreshTaskDetail(event.payload.task.id);
        }
        return;
      }

      if (
        event.eventType === "task.run.created" ||
        event.eventType === "task.run.updated" ||
        event.eventType === "task.step.created" ||
        event.eventType === "task.step.updated"
      ) {
        const taskId =
          "taskRun" in event.payload ? event.payload.taskRun.taskId : event.payload.step.taskId;

        if (selectedTaskIdRef.current === taskId) {
          void refreshTaskDetail(taskId);
        }
        return;
      }

      if (event.eventType === "task.attention.required") {
        if (selectedTaskIdRef.current === event.payload.task.id) {
          void refreshTaskDetail(event.payload.task.id);
        }
      }
    });

    return unsubscribe;
  }, [conversation?.id]);

  async function handleSendMessage(draft: string): Promise<void> {
    if (!workspace || !conversation || !draft.trim()) {
      return;
    }

    setBusyLabel("Sending message...");
    setErrorText(null);

    try {
      await window.paopao.sendMessage({
        workspaceId: workspace.id,
        conversationId: conversation.id,
        content: draft
      });
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to send message.");
    } finally {
      setBusyLabel(null);
    }
  }

  async function handleResumeTask(task: TaskSummary, draft?: string): Promise<void> {
    setBusyLabel("Resuming task...");
    setErrorText(null);

    try {
      await window.paopao.resumeTask({
        taskId: task.id,
        userInput: draft?.trim() ? draft.trim() : undefined
      });
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to resume task.");
    } finally {
      setBusyLabel(null);
    }
  }

  async function handleRetryTask(task: TaskSummary): Promise<void> {
    setBusyLabel("Retrying task...");
    setErrorText(null);

    try {
      await window.paopao.retryTask({
        taskId: task.id
      });
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to retry task.");
    } finally {
      setBusyLabel(null);
    }
  }

  const selectedTask = useMemo(
    () => tasks.find((task) => task.id === selectedTaskId) ?? null,
    [selectedTaskId, tasks]
  );

  return {
    // State
    workspace,
    conversation,
    messages,
    tasks,
    selectedTaskId,
    selectedTask,
    taskDetail,
    busyLabel,
    errorText,

    // Actions
    handleWorkspaceOpen,
    handleSendMessage,
    handleResumeTask,
    handleRetryTask,
    setSelectedTaskId: (taskId: string) => {
      setSelectedTaskId(taskId);
      void refreshTaskDetail(taskId);
    }
  };
}
