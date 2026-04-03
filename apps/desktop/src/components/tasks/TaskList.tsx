import React from "react";
import type { TaskSummary, AttentionReason, HarnessPhase } from "@paopao/shared";
import { toTaskUiStatus } from "@paopao/shared";

function formatHarnessPhase(phase: HarnessPhase | null): string {
  return phase ? phase.replaceAll("_", " ") : "n/a";
}

function formatAttentionReason(reason: AttentionReason | null): string {
  return reason ? reason.replaceAll("_", " ") : "n/a";
}

interface TaskListProps {
  tasks: TaskSummary[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
}

export function TaskList({ tasks, selectedTaskId, onSelectTask }: TaskListProps) {
  if (tasks.length === 0) {
    return (
      <div className="task-list">
        <div className="empty-state">还没有任务。第一条消息发出后，这里会立刻出现主任务卡片。</div>
      </div>
    );
  }

  return (
    <div className="task-list">
      {tasks.map((task) => (
        <button
          key={task.id}
          className={`task-item ${task.id === selectedTaskId ? "task-item-active" : ""}`}
          onClick={() => onSelectTask(task.id)}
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
          <div className="task-summary">{task.outputSummary ?? "No final assistant result yet."}</div>
        </button>
      ))}
    </div>
  );
}
