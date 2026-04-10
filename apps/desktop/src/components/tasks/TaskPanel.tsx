import React, { useEffect, useState } from "react";
import type { TaskSnapshot } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../../state/paopaoStore";

type TaskPanelProps = {
  collapsed: boolean;
  onToggleCollapsed: () => void;
};

type TaskSection = {
  key: "running" | "blocked" | "pending" | "completed";
  title: string;
  description: string;
  tasks: TaskSnapshot[];
};

function getTaskGroup(task: TaskSnapshot): TaskSection["key"] {
  if (task.status === "running") {
    return "running";
  }

  if (
    task.status === "failed"
    || task.status === "cancelled"
    || task.status === "abandoned"
    || task.phase === "blocked"
  ) {
    return "blocked";
  }

  if (task.status === "completed") {
    return "completed";
  }

  return "pending";
}

function getTaskGroupRank(group: TaskSection["key"]): number {
  switch (group) {
    case "running":
      return 0;
    case "blocked":
      return 1;
    case "pending":
      return 2;
    case "completed":
      return 3;
    default:
      return 4;
  }
}

function sortTasksForDisplay(tasks: TaskSnapshot[]): TaskSnapshot[] {
  return [...tasks].sort((left, right) => {
    const groupDelta = getTaskGroupRank(getTaskGroup(left)) - getTaskGroupRank(getTaskGroup(right));
    if (groupDelta !== 0) {
      return groupDelta;
    }

    return right.updatedAt.localeCompare(left.updatedAt);
  });
}

function formatTaskStatus(status: TaskSnapshot["status"]): string {
  switch (status) {
    case "running":
      return "Running";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "abandoned":
      return "Abandoned";
    default:
      return "Pending";
  }
}

function formatTaskPhase(phase: TaskSnapshot["phase"]): string {
  switch (phase) {
    case "planning":
      return "Planning";
    case "executing":
      return "Executing";
    case "verifying":
      return "Verifying";
    case "completed":
      return "Completed";
    case "blocked":
      return "Blocked";
    default:
      return phase;
  }
}

function formatTaskKind(kind: TaskSnapshot["kind"]): string {
  switch (kind) {
    case "subagent":
      return "Subagent";
    case "user_request":
      return "Task";
    default:
      return kind;
  }
}

function formatAgentType(agentType: string | null | undefined): string {
  if (!agentType) {
    return "Unknown Agent";
  }

  return agentType
    .split("-")
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function formatContextMode(mode: string | null | undefined): string {
  switch (mode) {
    case "none":
      return "No Parent Context";
    case "summary":
      return "Summary Context";
    case "recent":
      return "Recent Context";
    case "fork":
      return "Fork Context";
    default:
      return "Context Unknown";
  }
}

function formatExecutionMode(mode: string | null | undefined): string {
  switch (mode) {
    case "background":
      return "Background";
    case "sync":
      return "Sync";
    default:
      return "Execution Unknown";
  }
}

function formatVerificationStatus(status: TaskSnapshot["verification"]["status"]): string {
  switch (status) {
    case "passed":
      return "Verified";
    case "failed":
      return "Verify Failed";
    default:
      return "Not Verified";
  }
}

function getStatusBadgeTone(status: TaskSnapshot["status"]): string {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
    case "abandoned":
      return "cancelled";
    default:
      return "queued";
  }
}

function getPhaseBadgeTone(phase: TaskSnapshot["phase"]): string {
  switch (phase) {
    case "verifying":
      return "planned";
    case "completed":
      return "succeeded";
    case "blocked":
      return "blocked";
    case "executing":
      return "running";
    default:
      return "queued";
  }
}

function getVerificationBadgeTone(status: TaskSnapshot["verification"]["status"]): string {
  switch (status) {
    case "passed":
      return "succeeded";
    case "failed":
      return "failed";
    default:
      return "queued";
  }
}

function getRiskBadgeTone(riskLevel: string | null | undefined): string {
  switch (riskLevel) {
    case "low":
      return "succeeded";
    case "medium":
      return "planned";
    case "high":
      return "failed";
    default:
      return "queued";
  }
}

function getTaskPreview(task: TaskSnapshot): string {
  return task.latestSummary ?? task.errorText ?? task.input;
}

function buildTaskSections(tasks: TaskSnapshot[]): TaskSection[] {
  const sortedTasks = sortTasksForDisplay(tasks);
  const sections: TaskSection[] = [
    {
      key: "running",
      title: "Running",
      description: "正在推进的显式任务和 sidechain。",
      tasks: []
    },
    {
      key: "blocked",
      title: "Blocked",
      description: "失败、取消或已被阻塞的工作项。",
      tasks: []
    },
    {
      key: "pending",
      title: "Pending",
      description: "已显式创建，但尚未进入执行的工作项。",
      tasks: []
    },
    {
      key: "completed",
      title: "Completed",
      description: "已完成并保留给当前会话参考的工作项。",
      tasks: []
    }
  ];

  for (const task of sortedTasks) {
    sections.find((section) => section.key === getTaskGroup(task))?.tasks.push(task);
  }

  return sections.filter((section) => section.tasks.length > 0);
}

export function TaskPanel({ collapsed, onToggleCollapsed }: TaskPanelProps) {
  const tasks = usePaopaoSelector((state) => state.tasks);
  const sessions = usePaopaoSelector((state) => state.sessions);
  const workspaceId = usePaopaoSelector((state) => state.workspace?.id ?? null);
  const actions = usePaopaoActions();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  const displayTasks = sortTasksForDisplay(tasks);
  const taskSections = buildTaskSections(displayTasks);
  const selectedTask =
    displayTasks.find((task) => task.id === selectedTaskId) ?? displayTasks[0] ?? null;
  const taskSession = selectedTask
    ? sessions.find((session) => session.id === selectedTask.sessionId) ?? null
    : null;
  const childSession = selectedTask?.childSessionId
    ? sessions.find((session) => session.id === selectedTask.childSessionId) ?? null
    : null;
  const parentTask = selectedTask?.parentTaskId
    ? tasks.find((task) => task.id === selectedTask.parentTaskId) ?? null
    : null;
  const recentChecks = selectedTask?.verification.checks.slice(-3).reverse() ?? [];
  const selectedSubagent = selectedTask?.subagent ?? null;
  const selectedHandoff = selectedSubagent?.handoff ?? null;

  const summary = {
    running: tasks.filter((task) => getTaskGroup(task) === "running").length,
    blocked: tasks.filter((task) => getTaskGroup(task) === "blocked").length,
    pending: tasks.filter((task) => getTaskGroup(task) === "pending").length,
    completed: tasks.filter((task) => getTaskGroup(task) === "completed").length
  };

  useEffect(() => {
    if (displayTasks.length === 0) {
      setSelectedTaskId(null);
      return;
    }

    if (!selectedTaskId || !displayTasks.some((task) => task.id === selectedTaskId)) {
      setSelectedTaskId(displayTasks[0].id);
    }
  }, [displayTasks, selectedTaskId]);

  if (collapsed) {
    const activeCount = summary.running + summary.blocked;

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
          {activeCount > 0 ? <span className="task-panel-collapsed-count">{activeCount}</span> : null}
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
            <h2>Workboard</h2>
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

      <div className="task-panel-summary">
        <div className="task-summary-card">
          <span className="section-label">Running</span>
          <strong>{summary.running}</strong>
        </div>
        <div className="task-summary-card">
          <span className="section-label">Blocked</span>
          <strong>{summary.blocked}</strong>
        </div>
        <div className="task-summary-card">
          <span className="section-label">Pending</span>
          <strong>{summary.pending}</strong>
        </div>
        <div className="task-summary-card">
          <span className="section-label">Completed</span>
          <strong>{summary.completed}</strong>
        </div>
      </div>

      {displayTasks.length === 0 ? (
        <div className="task-panel-empty empty-state">
          还没有显式 task。模型创建 task、触发 subagent，或后续 automation 产生工作项后，这里会显示当前会话真正需要跟踪的工作板。
        </div>
      ) : (
        <div className="task-workboard">
          <div className="task-workboard-list">
            {taskSections.map((section) => (
              <section key={section.key} className="task-section">
                <div className="task-section-header">
                  <div>
                    <div className="section-label">{section.title}</div>
                    <div className="task-section-copy">{section.description}</div>
                  </div>
                  <span className="task-section-count">{section.tasks.length}</span>
                </div>

                <div className="task-section-items">
                  {section.tasks.map((task) => (
                    <button
                      key={task.id}
                      type="button"
                      className={`task-item ${task.id === selectedTask?.id ? "task-item-active" : ""}`}
                      onClick={() => setSelectedTaskId(task.id)}
                    >
                      <div className="task-item-top">
                        <span className="task-title">{task.title}</span>
                        <span className={`badge badge-${getStatusBadgeTone(task.status)}`}>
                          {formatTaskStatus(task.status)}
                        </span>
                      </div>

                      <div className="task-chip-row">
                        <span className="task-chip">{formatTaskKind(task.kind)}</span>
                        {task.subagent ? (
                          <span className="task-chip task-chip-accent">
                            {formatAgentType(task.subagent.agentType)}
                          </span>
                        ) : null}
                        {task.subagent?.executionMode ? (
                          <span className="task-chip">
                            {formatExecutionMode(task.subagent.executionMode)}
                          </span>
                        ) : null}
                        <span className={`badge badge-${getPhaseBadgeTone(task.phase)}`}>
                          {formatTaskPhase(task.phase)}
                        </span>
                        <span className={`badge badge-${getVerificationBadgeTone(task.verification.status)}`}>
                          {formatVerificationStatus(task.verification.status)}
                        </span>
                      </div>

                      <div className="task-goal">{getTaskPreview(task)}</div>
                    </button>
                  ))}
                </div>
              </section>
            ))}
          </div>

          {selectedTask ? (
            <article className="task-detail">
              <div className="detail-block">
                <div className="section-label">Task Detail</div>
                <h3>{selectedTask.title}</h3>
                <p className="task-goal">{selectedTask.input}</p>
              </div>

              <div className="task-detail-metrics">
                <div className="task-metric-card">
                  <span className="section-label">Kind</span>
                  <strong>
                    {selectedSubagent
                      ? formatAgentType(selectedSubagent.agentType)
                      : formatTaskKind(selectedTask.kind)}
                  </strong>
                </div>
                <div className="task-metric-card">
                  <span className="section-label">Status</span>
                  <strong>{formatTaskStatus(selectedTask.status)}</strong>
                </div>
                <div className="task-metric-card">
                  <span className="section-label">Phase</span>
                  <strong>{formatTaskPhase(selectedTask.phase)}</strong>
                </div>
                <div className="task-metric-card">
                  <span className="section-label">Verification</span>
                  <strong>{formatVerificationStatus(selectedTask.verification.status)}</strong>
                </div>
              </div>

              {selectedSubagent ? (
                <div className="detail-block subagent-briefing-card">
                  <div className="section-label">Subagent Briefing</div>
                  <div className="subagent-meta-grid">
                    <div className="subagent-meta-item">
                      <span>Context</span>
                      <strong>{formatContextMode(selectedSubagent.contextMode)}</strong>
                    </div>
                    <div className="subagent-meta-item">
                      <span>Execution</span>
                      <strong>{formatExecutionMode(selectedSubagent.executionMode)}</strong>
                    </div>
                    <div className="subagent-meta-item">
                      <span>Scope</span>
                      <strong>{selectedSubagent.readOnly ? "Read-only" : "Can edit"}</strong>
                    </div>
                    <div className="subagent-meta-item">
                      <span>Lifecycle</span>
                      <strong>{selectedSubagent.lifecycleStatus ?? selectedTask.status}</strong>
                    </div>
                  </div>

                  {selectedSubagent.reason ? (
                    <div className="subagent-callout">
                      <span className="section-label">Why delegated</span>
                      <p>{selectedSubagent.reason}</p>
                    </div>
                  ) : null}

                  {selectedSubagent.expectedOutput ? (
                    <div className="subagent-callout">
                      <span className="section-label">Expected Output</span>
                      <p>{selectedSubagent.expectedOutput}</p>
                    </div>
                  ) : null}

                  {selectedSubagent.acceptanceCriteria.length > 0 ? (
                    <div className="subagent-callout">
                      <span className="section-label">Acceptance Criteria</span>
                      <ul className="compact-list">
                        {selectedSubagent.acceptanceCriteria.map((criterion) => (
                          <li key={criterion}>{criterion}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {selectedSubagent.outputContract.length > 0 ? (
                    <div className="subagent-callout">
                      <span className="section-label">Output Contract</span>
                      <ul className="compact-list">
                        {selectedSubagent.outputContract.map((contractItem) => (
                          <li key={contractItem}>{contractItem}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {selectedHandoff ? (
                <div className="detail-block subagent-handoff-card">
                  <div className="detail-row">
                    <div>
                      <div className="section-label">Subagent Handoff</div>
                      <h4>{selectedHandoff.status}</h4>
                    </div>
                    <span className={`badge badge-${getRiskBadgeTone(selectedHandoff.riskLevel)}`}>
                      risk: {selectedHandoff.riskLevel}
                    </span>
                  </div>
                  <p className="task-summary">{selectedHandoff.summary}</p>

                  {selectedHandoff.changedFiles.length > 0 ? (
                    <div className="subagent-callout">
                      <span className="section-label">Changed Files</span>
                      <ul className="compact-list">
                        {selectedHandoff.changedFiles.map((filePath) => (
                          <li key={filePath}>{filePath}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {selectedHandoff.verification.length > 0 ? (
                    <div className="subagent-callout">
                      <span className="section-label">Verification</span>
                      <ul className="compact-list">
                        {selectedHandoff.verification.map((command) => (
                          <li key={command}>{command}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {selectedHandoff.requiresAction || selectedHandoff.riskNotes ? (
                    <div className="subagent-callout subagent-callout-warning">
                      <span className="section-label">Attention</span>
                      <p>{selectedHandoff.riskNotes ?? "Subagent needs follow-up action before this work can be considered complete."}</p>
                    </div>
                  ) : null}
                </div>
              ) : null}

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

              {selectedTask.plan.length > 0 ? (
                <div className="detail-block">
                  <div className="section-label">Plan</div>
                  <ol className="detail-list">
                    {selectedTask.plan.map((step) => (
                      <li key={step.id}>
                        <div className="detail-row">
                          <span>{step.title}</span>
                          <span className={`badge badge-${getPhaseBadgeTone(
                            step.status === "completed"
                              ? "completed"
                              : step.status === "in_progress"
                                ? "executing"
                                : step.status === "blocked"
                                  ? "blocked"
                                  : "planning"
                          )}`}>{step.status}</span>
                        </div>
                        {step.notes ? <div className="detail-summary">{step.notes}</div> : null}
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}

              <div className="detail-block">
                <div className="section-label">Verification Evidence</div>
                {recentChecks.length > 0 ? (
                  <div className="tool-list">
                    {recentChecks.map((check) => (
                      <div key={check.id} className="tool-item">
                        <div className="detail-row">
                          <span>{check.label}</span>
                          <span className={`badge badge-${getVerificationBadgeTone(check.status)}`}>
                            {check.status}
                          </span>
                        </div>
                        <div className="tool-summary">{check.command}</div>
                        {check.summary ? <div className="task-summary">{check.summary}</div> : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="empty-inline">还没有记录验证证据。</div>
                )}
              </div>

              <div className="detail-block">
                <div className="section-label">Related Work</div>
                <div className="tool-list">
                  {parentTask ? (
                    <div className="tool-item">
                      <div className="detail-row">
                        <span>Parent Task</span>
                        <button
                          type="button"
                          className="mini-link-button"
                          onClick={() => setSelectedTaskId(parentTask.id)}
                        >
                          Open
                        </button>
                      </div>
                      <div className="tool-summary">{parentTask.title}</div>
                    </div>
                  ) : null}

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
                  ) : null}

                  {!parentTask && !taskSession && !childSession ? (
                    <div className="empty-inline">这个 task 暂时没有可跳转的关联工作项。</div>
                  ) : null}
                </div>
              </div>
            </article>
          ) : (
            <div className="task-detail">
              <div className="empty-inline">选择一个 task 查看详情。</div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
