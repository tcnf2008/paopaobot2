import React from "react";
import type { SessionSnapshot, TaskSnapshot } from "@paopao/shared";

type TaskPanelProps = {
  tasks: TaskSnapshot[];
  sessions: SessionSnapshot[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onSelectSession: (sessionId: string) => void;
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

export function TaskPanel({
  tasks,
  sessions,
  selectedTaskId,
  onSelectTask,
  onSelectSession
}: TaskPanelProps) {
  const selectedTask =
    tasks.find((task) => task.id === selectedTaskId) ?? tasks[0] ?? null;
  const taskSession = selectedTask
    ? sessions.find((session) => session.id === selectedTask.sessionId) ?? null
    : null;
  const childSession = selectedTask?.childSessionId
    ? sessions.find((session) => session.id === selectedTask.childSessionId) ?? null
    : null;

  return (
    <section className="panel panel-tasks">
      <div className="panel-header">
        <div className="section-label">Tasks And Subagents</div>
        <h2>Execution Graph</h2>
      </div>

      <div className="task-list">
        {tasks.length === 0 ? (
          <div className="empty-state">
            还没有 task。触发 subagent 后，这里会显示主任务、子任务和 sidechain 关系。
          </div>
        ) : (
          <>
            {tasks.map((task) => (
              <button
                key={task.id}
                type="button"
                className={`task-item ${task.id === selectedTask?.id ? "task-item-active" : ""}`}
                onClick={() => onSelectTask(task.id)}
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
                            onClick={() => onSelectSession(taskSession.id)}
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
                            onClick={() => onSelectSession(childSession.id)}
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
              </article>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
