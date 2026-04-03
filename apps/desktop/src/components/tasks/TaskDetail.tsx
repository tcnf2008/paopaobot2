import React, { useState } from "react";
import type { TaskSummary, TaskDetailSnapshot, AttentionReason, HarnessPhase } from "@paopao/shared";
import { toTaskUiStatus } from "@paopao/shared";

function formatHarnessPhase(phase: HarnessPhase | null): string {
  return phase ? phase.replaceAll("_", " ") : "n/a";
}

function formatAttentionReason(reason: AttentionReason | null): string {
  return reason ? reason.replaceAll("_", " ") : "n/a";
}

interface TaskDetailProps {
  task: TaskSummary | null;
  detail: TaskDetailSnapshot | null;
  disabled: boolean;
  onResume: (task: TaskSummary, draft?: string) => Promise<void>;
  onRetry: (task: TaskSummary) => Promise<void>;
}

export function TaskDetail({ task, detail, disabled, onResume, onRetry }: TaskDetailProps) {
  const [draft, setDraft] = useState("");

  if (!task || !detail) {
    return (
      <div className="task-detail">
        <div className="section-label">Task Detail</div>
        <div className="empty-state">选择一个任务后，这里会展示当前运行、步骤时间线和摘要。</div>
      </div>
    );
  }

  const handleResume = async () => {
    await onResume(task, draft);
    setDraft("");
  };

  return (
    <div className="task-detail">
      <div className="section-label">Task Detail</div>
      <div className="detail-block">
        <h3>{task.title}</h3>
        <div className="detail-row">
          <span>Raw Status</span>
          <span>{task.status}</span>
        </div>
        <div className="detail-row">
          <span>UI Status</span>
          <span>{toTaskUiStatus(task.status)}</span>
        </div>
        <div className="detail-row">
          <span>Execution Mode</span>
          <span>{task.executionMode}</span>
        </div>
        <div className="detail-row">
          <span>Harness Phase</span>
          <span>{formatHarnessPhase(task.harnessPhase)}</span>
        </div>
        <div className="detail-row">
          <span>Attention</span>
          <span>{formatAttentionReason(task.attentionReason)}</span>
        </div>
        <div className="detail-row">
          <span>Trigger Source</span>
          <span>{task.triggerSource}</span>
        </div>
        <div className="detail-summary">{task.outputSummary ?? task.goal}</div>
        
        {task.status === "waiting_user" ? (
          <div className="detail-summary" style={{ marginTop: 12 }}>
            <textarea
              className="composer"
              style={{ width: "100%", minHeight: 60, padding: 8 }}
              placeholder="Provide additional input to resume..."
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={disabled}
            />
          </div>
        ) : null}
        
        {task.status === "waiting_user" || task.status === "blocked" ? (
          <button
            className="primary-button"
            style={{ marginTop: 12 }}
            disabled={disabled}
            onClick={() => { void handleResume(); }}
          >
            Resume Task
          </button>
        ) : null}
        
        {task.status === "failed" ? (
          <button
            className="primary-button"
            style={{ marginTop: 12 }}
            disabled={disabled}
            onClick={() => { void onRetry(task); }}
          >
            Retry Task
          </button>
        ) : null}
      </div>

      <div className="detail-block">
        <h4>Runs</h4>
        <ul className="detail-list">
          {detail.runs.map((run) => (
            <li key={run.id}>
              Attempt {run.attemptNo} · {run.status} · {formatHarnessPhase(run.harnessPhase)}
            </li>
          ))}
        </ul>
      </div>

      <div className="detail-block">
        <h4>Steps</h4>
        <ol className="step-list">
          {detail.steps.map((step) => (
            <li key={step.id} className="step-item">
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
        {detail.tools.length === 0 ? (
          <div className="empty-inline">No tool invocation recorded yet.</div>
        ) : (
          <ul className="tool-list">
            {detail.tools.map((tool) => (
              <li key={tool.id} className="tool-item">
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
    </div>
  );
}
