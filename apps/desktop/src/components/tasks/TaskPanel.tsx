import React, { useEffect, useState } from "react";
import type { TaskSnapshot } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../../state/paopaoStore";

type TaskPanelProps = {
  collapsed: boolean;
  onToggleCollapsed: () => void;
};

function formatTaskStatus(status: TaskSnapshot["status"]): string {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return "pending";
  }
}

export function TaskPanel({ collapsed, onToggleCollapsed }: TaskPanelProps) {
  const tasks = usePaopaoSelector((state) => state.tasks);
  const sessions = usePaopaoSelector((state) => state.sessions);
  const workspaceId = usePaopaoSelector((state) => state.workspace?.id ?? null);
  const browserSession = usePaopaoSelector((state) => state.browserSession);
  const actions = usePaopaoActions();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  useEffect(() => {
    if (tasks.length === 0) {
      setSelectedTaskId(null);
      return;
    }

    if (!selectedTaskId || !tasks.some((task) => task.id === selectedTaskId)) {
      setSelectedTaskId(tasks[0].id);
    }
  }, [tasks, selectedTaskId]);

  const selectedTask =
    tasks.find((task) => task.id === selectedTaskId) ?? tasks[0] ?? null;
  const taskSession = selectedTask
    ? sessions.find((session) => session.id === selectedTask.sessionId) ?? null
    : null;
  const childSession = selectedTask?.childSessionId
    ? sessions.find((session) => session.id === selectedTask.childSessionId) ?? null
    : null;

  if (collapsed) {
    return (
      <section className="panel panel-tasks panel-tasks-collapsed">
        <button
          type="button"
          className="task-panel-toggle task-panel-toggle-collapsed"
          onClick={onToggleCollapsed}
          aria-expanded="false"
          title="展开 Tasks And Subagents"
        >
          <span className="task-panel-toggle-label">Tasks</span>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>
      </section>
    );
  }

  return (
    <section className="panel panel-tasks">
      <div className="panel-header">
        <div className="task-panel-header-row">
          <div>
            <div className="section-label">Tasks And Subagents</div>
            <h2>Execution Graph</h2>
          </div>
          <button
            type="button"
            className="task-panel-toggle"
            onClick={onToggleCollapsed}
            aria-expanded="true"
            title="收起 Tasks And Subagents"
          >
            <span>收起</span>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
        </div>
      </div>

      <div className="task-list">
        {tasks.length === 0 ? (
          <div className="empty-state">
            还没有显式 task。模型创建 task 或触发 subagent 后，这里会显示可跟踪的工作项和 sidechain 关系。
          </div>
        ) : (
          <>
            {tasks.map((task) => (
              <button
                key={task.id}
                type="button"
                className={`task-item ${task.id === selectedTask?.id ? "task-item-active" : ""}`}
                onClick={() => setSelectedTaskId(task.id)}
              >
                <div className="task-item-top">
                  <span className="task-title">{task.title}</span>
                  <span className={`badge badge-${formatTaskStatus(task.status)}`}>{task.status}</span>
                </div>
                <div className="detail-summary">{task.kind}</div>
                <div className="task-goal">{task.input}</div>
              </button>
            ))}

            {selectedTask ? (
              <article className="task-detail">
                <div className="detail-block">
                  <div className="section-label">Task Detail</div>
                  <h3>{selectedTask.title}</h3>
                  <p className="task-goal">{selectedTask.input}</p>
                </div>

                <div className="detail-block">
                  <div className="detail-row">
                    <span className="section-label">Kind</span>
                    <span>{selectedTask.kind}</span>
                  </div>
                  <div className="detail-row">
                    <span className="section-label">Status</span>
                    <span>{selectedTask.status}</span>
                  </div>
                  {selectedTask.latestSummary ? (
                    <div className="detail-block">
                      <div className="section-label">Latest Summary</div>
                      <div className="task-summary">{selectedTask.latestSummary}</div>
                    </div>
                  ) : null}
                  {selectedTask.errorText ? (
                    <div className="detail-block">
                      <div className="section-label">Error</div>
                      <div className="error-text">{selectedTask.errorText}</div>
                    </div>
                  ) : null}
                </div>

                <div className="detail-block">
                  <div className="section-label">Related Sessions</div>
                  <div className="tool-list">
                    {taskSession ? (
                      <div className="tool-item">
                        <div className="detail-row">
                          <span>Main Session</span>
                          <button
                            type="button"
                            className="mini-link-button"
                            onClick={() => {
                              if (workspaceId) {
                                void actions.selectSession(workspaceId, taskSession.id);
                              }
                            }}
                          >
                            Open
                          </button>
                        </div>
                        <div className="tool-summary">
                          {taskSession.title} · {taskSession.status}
                        </div>
                      </div>
                    ) : null}

                    {childSession ? (
                      <div className="tool-item">
                        <div className="detail-row">
                          <span>Sidechain Session</span>
                          <button
                            type="button"
                            className="mini-link-button"
                            onClick={() => {
                              if (workspaceId) {
                                void actions.selectSession(workspaceId, childSession.id);
                              }
                            }}
                          >
                            Open
                          </button>
                        </div>
                        <div className="tool-summary">
                          {childSession.title} · {childSession.status}
                        </div>
                      </div>
                    ) : (
                      <div className="empty-inline">这个 task 还没有 sidechain session。</div>
                    )}
                  </div>
                </div>

                <div className="detail-block">
                  <div className="section-label">Browser Session</div>
                  {browserSession ? (
                    <div className="tool-list">
                      <div className="tool-item">
                        <div className="detail-row">
                          <span>Status</span>
                          <span>{browserSession.status}{browserSession.live ? " · live" : ""}</span>
                        </div>
                        <div className="tool-summary">{browserSession.title ?? "(untitled page)"}</div>
                        <div className="task-summary">{browserSession.url ?? "No page opened yet."}</div>
                      </div>

                      {browserSession.lastAction ? (
                        <div className="tool-item">
                          <div className="section-label">Last Action</div>
                          <div className="tool-summary">{browserSession.lastAction}</div>
                        </div>
                      ) : null}

                      {browserSession.textPreview ? (
                        <div className="tool-item">
                          <div className="section-label">Text Preview</div>
                          <div className="tool-summary">{browserSession.textPreview}</div>
                        </div>
                      ) : null}

                      {browserSession.lastScreenshotPath ? (
                        <div className="tool-item">
                          <div className="section-label">Latest Screenshot</div>
                          <div className="tool-summary">{browserSession.lastScreenshotPath}</div>
                          <img
                            className="browser-preview-image"
                            src={browserSession.lastScreenshotPath}
                            alt="Latest browser screenshot"
                          />
                        </div>
                      ) : null}

                      {browserSession.interactables.length > 0 ? (
                        <div className="tool-item">
                          <div className="section-label">Interactables</div>
                          <div className="tool-summary">
                            {browserSession.interactables
                              .slice(0, 8)
                              .map((item) => `${item.selector} (${item.tagName}) ${item.text}`.trim())
                              .join(" | ")}
                          </div>
                        </div>
                      ) : null}

                      <div className="tool-item">
                        <div className="section-label">Note</div>
                        <div className="detail-summary">浏览器状态会随 BrowserOpen / BrowserInspect / BrowserAction / BrowserScreenshot 自动更新。</div>
                      </div>
                    </div>
                  ) : (
                    <div className="empty-inline">当前会话还没有 browser session。调用 BrowserOpen 后，这里会显示 live page 状态和截图。</div>
                  )}
                </div>
              </article>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
