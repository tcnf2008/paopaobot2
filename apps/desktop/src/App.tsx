import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  AttentionReason,
  ConversationMessageSnapshot,
  ConversationSnapshot,
  HarnessPhase,
  OpenWorkspaceResult,
  RuntimeEvent,
  TaskDetailSnapshot,
  TaskSummary,
  WorkspaceSnapshot
} from "@paopao/shared";
import { toTaskUiStatus } from "@paopao/shared";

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

function formatHarnessPhase(phase: HarnessPhase | null): string {
  return phase ? phase.replaceAll("_", " ") : "n/a";
}

function formatAttentionReason(reason: AttentionReason | null): string {
  return reason ? reason.replaceAll("_", " ") : "n/a";
}

const AUTO_SCROLL_THRESHOLD_PX = 80;

function MessageContent({ content }: { content: string }) {
  return (
    <div className="message-content markdown-body">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
    </div>
  );
}

export function App() {
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot | null>(null);
  const [conversation, setConversation] = useState<ConversationSnapshot | null>(null);
  const [messages, setMessages] = useState<ConversationMessageSnapshot[]>([]);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskDetailSnapshot | null>(null);
  const [draft, setDraft] = useState("");
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const selectedTaskIdRef = useRef<string | null>(null);
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);

  useEffect(() => {
    selectedTaskIdRef.current = selectedTaskId;
  }, [selectedTaskId]);

  useEffect(() => {
    const element = messageListRef.current;
    if (!element) {
      return;
    }

    shouldAutoScrollRef.current = true;
    element.scrollTop = element.scrollHeight;
  }, [conversation?.id]);

  useEffect(() => {
    const element = messageListRef.current;
    if (!element || !shouldAutoScrollRef.current) {
      return;
    }

    element.scrollTop = element.scrollHeight;
  }, [messages]);

  function handleMessageListScroll(): void {
    const element = messageListRef.current;
    if (!element) {
      return;
    }

    const distanceToBottom = element.scrollHeight - element.clientHeight - element.scrollTop;
    shouldAutoScrollRef.current = distanceToBottom <= AUTO_SCROLL_THRESHOLD_PX;
  }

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

  async function handleSendMessage(): Promise<void> {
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
      setDraft("");
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "Failed to send message.");
    } finally {
      setBusyLabel(null);
    }
  }

  async function handleResumeTask(task: TaskSummary): Promise<void> {
    setBusyLabel("Resuming task...");
    setErrorText(null);

    try {
      await window.paopao.resumeTask({
        taskId: task.id,
        userInput: draft.trim() ? draft.trim() : undefined
      });
      setDraft("");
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

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div>
          <div className="eyebrow">泡泡Bot</div>
          <h1>Desktop MVP Slice</h1>
          <p className="sidebar-copy">
            第二条切片已接入真实工具。当前支持 `Read`、`Grep`、`Bash`，并会把工具调用写入 SQLite。
          </p>
        </div>

        <button
          className="primary-button"
          onClick={() => {
            void handleWorkspaceOpen();
          }}
        >
          Open Workspace
        </button>

        <div className="workspace-card">
          <div className="section-label">Current Workspace</div>
          {workspace ? (
            <>
              <div className="workspace-name">{workspace.name}</div>
              <div className="workspace-path">{workspace.rootPath}</div>
            </>
          ) : (
            <div className="workspace-placeholder">No workspace selected.</div>
          )}
        </div>

        <div className="status-box">
          <div className="section-label">Runtime Status</div>
          <div>{busyLabel ?? "Idle"}</div>
          {errorText ? <div className="error-text">{errorText}</div> : null}
        </div>
      </aside>

      <main className="main-grid">
        <section className="panel panel-chat">
          <div className="panel-header">
            <div>
              <div className="section-label">Chat</div>
              <h2>{conversation?.title ?? "Conversation"}</h2>
            </div>
          </div>

          <div
            ref={messageListRef}
            className="message-list"
            onScroll={handleMessageListScroll}
          >
            {messages.length === 0 ? (
              <div className="empty-state">
                打开一个工作区，然后试试：
                <br />
                `Read README.md`
                <br />
                `Grep 任务 --path docs`
                <br />
                `Bash pwd`
              </div>
            ) : null}

            {messages.map((message) => (
              <article
                key={message.id}
                className={`message-card message-${message.role}`}
              >
                <div className="message-meta">
                  <span>{message.role}</span>
                  <span>{new Date(message.createdAt).toLocaleTimeString()}</span>
                </div>
                <MessageContent content={message.contentText} />
                {message.taskId ? <div className="message-link">Task {message.taskId}</div> : null}
              </article>
            ))}
          </div>

          <div className="composer">
            <textarea
              placeholder="Describe a goal for the assistant..."
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
              }}
              disabled={!workspace || !!busyLabel}
            />
            <button
              className="primary-button"
              onClick={() => {
                void handleSendMessage();
              }}
              disabled={!workspace || !draft.trim() || !!busyLabel}
            >
              Send
            </button>
          </div>
        </section>

        <section className="panel panel-tasks">
          <div className="panel-header">
            <div>
              <div className="section-label">Tasks</div>
              <h2>{tasks.length} tracked</h2>
            </div>
          </div>

          <div className="task-list">
            {tasks.length === 0 ? (
              <div className="empty-state">还没有任务。第一条消息发出后，这里会立刻出现主任务卡片。</div>
            ) : null}

            {tasks.map((task) => (
              <button
                key={task.id}
                className={`task-item ${task.id === selectedTaskId ? "task-item-active" : ""}`}
                onClick={() => {
                  setSelectedTaskId(task.id);
                  void refreshTaskDetail(task.id);
                }}
              >
                <div className="task-item-top">
                  <span className="task-title">{task.title}</span>
                  <span className={`badge badge-${task.status}`}>{toTaskUiStatus(task.status)}</span>
                </div>
                <div className="task-goal">{task.goal}</div>
                <div className="task-summary">Phase: {formatHarnessPhase(task.harnessPhase)}</div>
                {task.attentionReason ? (
                  <div className="task-summary">
                    Attention: {formatAttentionReason(task.attentionReason)}
                  </div>
                ) : null}
                <div className="task-summary">{task.outputSummary ?? "Waiting for summary..."}</div>
              </button>
            ))}
          </div>

          <div className="task-detail">
            <div className="section-label">Task Detail</div>
            {selectedTask && taskDetail ? (
              <>
                <div className="detail-block">
                  <h3>{selectedTask.title}</h3>
                  <div className="detail-row">
                    <span>Raw Status</span>
                    <span>{selectedTask.status}</span>
                  </div>
                  <div className="detail-row">
                    <span>UI Status</span>
                    <span>{toTaskUiStatus(selectedTask.status)}</span>
                  </div>
                  <div className="detail-row">
                    <span>Execution Mode</span>
                    <span>{selectedTask.executionMode}</span>
                  </div>
                  <div className="detail-row">
                    <span>Harness Phase</span>
                    <span>{formatHarnessPhase(selectedTask.harnessPhase)}</span>
                  </div>
                  <div className="detail-row">
                    <span>Attention</span>
                    <span>{formatAttentionReason(selectedTask.attentionReason)}</span>
                  </div>
                  <div className="detail-row">
                    <span>Trigger Source</span>
                    <span>{selectedTask.triggerSource}</span>
                  </div>
                  <div className="detail-summary">{selectedTask.outputSummary ?? selectedTask.goal}</div>
                  {selectedTask.status === "waiting_user" ? (
                    <div className="detail-summary">
                      Composer text will be used as additional input when resuming.
                    </div>
                  ) : null}
                  {selectedTask.status === "waiting_user" || selectedTask.status === "blocked" ? (
                    <button
                      className="primary-button"
                      disabled={!!busyLabel}
                      onClick={() => {
                        void handleResumeTask(selectedTask);
                      }}
                    >
                      Resume Task
                    </button>
                  ) : null}
                  {selectedTask.status === "failed" ? (
                    <button
                      className="primary-button"
                      disabled={!!busyLabel}
                      onClick={() => {
                        void handleRetryTask(selectedTask);
                      }}
                    >
                      Retry Task
                    </button>
                  ) : null}
                </div>

                <div className="detail-block">
                  <h4>Runs</h4>
                  <ul className="detail-list">
                    {taskDetail.runs.map((run) => (
                      <li key={run.id}>
                        Attempt {run.attemptNo} · {run.status} · {formatHarnessPhase(run.harnessPhase)}
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="detail-block">
                  <h4>Steps</h4>
                  <ol className="step-list">
                    {taskDetail.steps.map((step) => (
                      <li
                        key={step.id}
                        className="step-item"
                      >
                        <div className="step-head">
                          <span>
                            {step.stepIndex}. {step.title}
                          </span>
                          <span>{step.status}</span>
                        </div>
                        <div className="step-kind">{step.kind}</div>
                        {step.outputPreview ? (
                          <div className="step-preview">{step.outputPreview}</div>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </div>

                <div className="detail-block">
                  <h4>Tool Calls</h4>
                  {taskDetail.tools.length === 0 ? (
                    <div className="empty-inline">No tool invocation recorded yet.</div>
                  ) : (
                    <ul className="tool-list">
                      {taskDetail.tools.map((tool) => (
                        <li
                          key={tool.id}
                          className="tool-item"
                        >
                          <div className="step-head">
                            <span>
                              {tool.toolName} · {tool.status}
                            </span>
                            <span>{tool.durationMs ? `${tool.durationMs} ms` : "pending"}</span>
                          </div>
                          <div className="tool-summary">{tool.inputSummary}</div>
                          {tool.outputPreview ? (
                            <div className="step-preview">{tool.outputPreview}</div>
                          ) : null}
                          {tool.errorText ? <div className="error-text">{tool.errorText}</div> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            ) : (
              <div className="empty-state">选择一个任务后，这里会展示当前运行、步骤时间线和摘要。</div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
