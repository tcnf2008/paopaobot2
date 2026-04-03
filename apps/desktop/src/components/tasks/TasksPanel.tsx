import React from "react";
import { Panel, Group as PanelGroup, Separator as PanelResizeHandle } from "react-resizable-panels";
import type { TaskSummary, TaskDetailSnapshot } from "@paopao/shared";
import { TaskList } from "./TaskList";
import { TaskDetail } from "./TaskDetail";

interface TasksPanelProps {
  tasks: TaskSummary[];
  selectedTaskId: string | null;
  selectedTask: TaskSummary | null;
  taskDetail: TaskDetailSnapshot | null;
  disabled: boolean;
  onSelectTask: (taskId: string) => void;
  onResumeTask: (task: TaskSummary, draft?: string) => Promise<void>;
  onRetryTask: (task: TaskSummary) => Promise<void>;
}

export function TasksPanel({
  tasks,
  selectedTaskId,
  selectedTask,
  taskDetail,
  disabled,
  onSelectTask,
  onResumeTask,
  onRetryTask
}: TasksPanelProps) {
  return (
    <section className="panel panel-tasks">
      <div className="panel-header">
        <div>
          <div className="section-label">Tasks</div>
          <h2>{tasks.length} tracked</h2>
        </div>
      </div>

      <PanelGroup orientation="vertical">
        <Panel defaultSize={50} minSize={20}>
          <TaskList
            tasks={tasks}
            selectedTaskId={selectedTaskId}
            onSelectTask={onSelectTask}
          />
        </Panel>

        <PanelResizeHandle className="resize-handle-vertical" />

        <Panel defaultSize={50} minSize={20}>
          <TaskDetail
            task={selectedTask}
            detail={taskDetail}
            disabled={disabled}
            onResume={onResumeTask}
            onRetry={onRetryTask}
          />
        </Panel>
      </PanelGroup>
    </section>
  );
}
