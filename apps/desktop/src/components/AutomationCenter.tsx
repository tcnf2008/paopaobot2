import { useEffect, useMemo, useState } from "react";
import type {
  AutomationRunSnapshot,
  AutomationSchedulePreset,
  AutomationScheduleSnapshot,
  AutomationSnapshot,
  AutomationStatus,
  WorkspaceSnapshot
} from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";

type AutomationCenterProps = {
  onOpenSession: () => void;
};

type AutomationFormState = {
  name: string;
  prompt: string;
  workspaceId: string;
  status: AutomationStatus;
  preset: AutomationSchedulePreset;
  time: string;
  weekday: number;
  customIntervalMinutes: string;
};

type AutomationTemplate = {
  id: string;
  title: string;
  description: string;
  prompt: string;
  preset: AutomationSchedulePreset;
};

const AUTOMATION_TEMPLATES: AutomationTemplate[] = [
  {
    id: "daily-status",
    title: "每日项目进展汇总",
    description: "每天自动整理当前工作区进展，方便开工前快速回看。",
    prompt: "请总结当前工作区最近的重要进展、待办和潜在风险，输出一份简洁的每日状态更新。",
    preset: "daily"
  },
  {
    id: "weekly-code",
    title: "每周代码变更摘要",
    description: "周期性整理本周代码改动、关键 PR 和风险项。",
    prompt: "请汇总当前工作区最近一周的主要代码变更、关键文件、潜在风险和建议下一步动作。",
    preset: "weekly"
  },
  {
    id: "log-triage",
    title: "日志巡检与问题归纳",
    description: "定期检查日志与异常线索，生成问题清单。",
    prompt: "请检查当前工作区相关日志与异常线索，归纳值得关注的问题、可能原因和建议排查顺序。",
    preset: "hourly"
  },
  {
    id: "docs-audit",
    title: "文档与技能资产整理",
    description: "定期回顾文档与技能资产，识别过期内容。",
    prompt: "请检查当前工作区的文档和技能资产，找出过期、冲突或缺失的信息，并给出整理建议。",
    preset: "weekdays"
  }
];

function formatDateTime(value: string | null): string {
  if (!value) {
    return "未执行";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleString();
}

function workspaceLabel(workspaces: WorkspaceSnapshot[], workspaceId: string): string {
  return workspaces.find((workspace) => workspace.id === workspaceId)?.name ?? workspaceId;
}

function parseTimeValue(value: string): { hour: number; minute: number } {
  const [hourText = "9", minuteText = "0"] = value.split(":");
  const hour = Math.min(23, Math.max(0, Number.parseInt(hourText, 10) || 0));
  const minute = Math.min(59, Math.max(0, Number.parseInt(minuteText, 10) || 0));
  return { hour, minute };
}

function scheduleToFormState(
  automation: AutomationSnapshot | null,
  currentWorkspaceId: string | null
): AutomationFormState {
  const schedule = automation?.schedule;
  const defaultTime = "09:00";

  if (!schedule) {
    return {
      name: "",
      prompt: "",
      workspaceId: currentWorkspaceId ?? "",
      status: "active",
      preset: "daily",
      time: defaultTime,
      weekday: 1,
      customIntervalMinutes: "120"
    };
  }

  if (schedule.preset === "hourly") {
    return {
      name: automation?.name ?? "",
      prompt: automation?.prompt ?? "",
      workspaceId: automation?.workspaceId ?? currentWorkspaceId ?? "",
      status: automation?.status ?? "active",
      preset: "hourly",
      time: defaultTime,
      weekday: 1,
      customIntervalMinutes: String(schedule.intervalMinutes)
    };
  }

  if (schedule.preset === "custom") {
    return {
      name: automation?.name ?? "",
      prompt: automation?.prompt ?? "",
      workspaceId: automation?.workspaceId ?? currentWorkspaceId ?? "",
      status: automation?.status ?? "active",
      preset: "custom",
      time: defaultTime,
      weekday: 1,
      customIntervalMinutes: String(schedule.intervalMinutes)
    };
  }

  if (schedule.preset === "weekly") {
    return {
      name: automation?.name ?? "",
      prompt: automation?.prompt ?? "",
      workspaceId: automation?.workspaceId ?? currentWorkspaceId ?? "",
      status: automation?.status ?? "active",
      preset: "weekly",
      time: `${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`,
      weekday: schedule.weekday,
      customIntervalMinutes: "120"
    };
  }

  return {
    name: automation?.name ?? "",
    prompt: automation?.prompt ?? "",
    workspaceId: automation?.workspaceId ?? currentWorkspaceId ?? "",
    status: automation?.status ?? "active",
    preset: schedule.preset,
    time: `${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`,
    weekday: 1,
    customIntervalMinutes: "120"
  };
}

function buildScheduleFromForm(form: AutomationFormState): AutomationScheduleSnapshot {
  if (form.preset === "hourly") {
    return {
      preset: "hourly",
      kind: "heartbeat",
      intervalMinutes: 60
    };
  }

  if (form.preset === "custom") {
    return {
      preset: "custom",
      kind: "heartbeat",
      intervalMinutes: Math.max(15, Number.parseInt(form.customIntervalMinutes, 10) || 60)
    };
  }

  const { hour, minute } = parseTimeValue(form.time);
  if (form.preset === "daily") {
    return {
      preset: "daily",
      kind: "heartbeat",
      hour,
      minute
    };
  }

  if (form.preset === "weekdays") {
    return {
      preset: "weekdays",
      kind: "heartbeat",
      hour,
      minute
    };
  }

  return {
    preset: "weekly",
    kind: "heartbeat",
    weekday: form.weekday as 0 | 1 | 2 | 3 | 4 | 5 | 6,
    hour,
    minute
  };
}

function formatSchedule(schedule: AutomationScheduleSnapshot): string {
  if (schedule.preset === "hourly") {
    return "每小时";
  }
  if (schedule.preset === "custom") {
    return `每 ${schedule.intervalMinutes} 分钟`;
  }

  const time = `${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`;
  if (schedule.preset === "daily") {
    return `每天 ${time}`;
  }
  if (schedule.preset === "weekdays") {
    return `工作日 ${time}`;
  }

  const weekdayLabels = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `每周 ${weekdayLabels[schedule.weekday]} ${time}`;
}

function formatAutomationStatus(status: AutomationStatus): string {
  return status === "active" ? "运行中" : "已暂停";
}

function formatAutomationRunStatus(status: AutomationRunSnapshot["status"]): string {
  switch (status) {
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "running":
      return "运行中";
    case "cancelled":
      return "已取消";
    default:
      return status;
  }
}

function formatAutomationRunTrigger(trigger: AutomationRunSnapshot["trigger"]): string {
  return trigger === "manual" ? "手动触发" : "定时触发";
}

function AutomationEditor({
  workspaces,
  initialState,
  isSaving,
  title,
  onClose,
  onSubmit
}: {
  workspaces: WorkspaceSnapshot[];
  initialState: AutomationFormState;
  isSaving: boolean;
  title: string;
  onClose: () => void;
  onSubmit: (form: AutomationFormState) => Promise<void>;
}) {
  const [form, setForm] = useState<AutomationFormState>(initialState);

  useEffect(() => {
    setForm(initialState);
  }, [initialState]);

  return (
    <div className="skills-library-backdrop" role="presentation" onClick={onClose}>
      <section
        className="skills-library-panel automation-editor-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="automation-editor-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="skills-library-header">
          <div>
            <div className="eyebrow">自动化</div>
            <h2 id="automation-editor-title">{title}</h2>
            <p className="skills-library-copy">首期自动化每次运行都会新建一条自动化会话。</p>
          </div>
          <button className="icon-button" type="button" aria-label="关闭自动化编辑器" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="automation-editor-form">
          <label className="settings-field">
            <span className="settings-field-label">自动化标题</span>
            <input
              className="settings-input"
              value={form.name}
              onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
              placeholder="例如：每日项目进展汇总"
            />
          </label>

          <label className="settings-field">
            <span className="settings-field-label">所属工作区</span>
            <select
              className="settings-input settings-select"
              value={form.workspaceId}
              onChange={(event) => setForm((current) => ({ ...current, workspaceId: event.target.value }))}
            >
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </label>

          <label className="settings-field automation-editor-full">
            <span className="settings-field-label">提示词 / 任务说明</span>
            <textarea
              className="settings-input automation-textarea"
              value={form.prompt}
              onChange={(event) => setForm((current) => ({ ...current, prompt: event.target.value }))}
              placeholder="描述自动化要做什么。"
            />
          </label>

          <label className="settings-field">
            <span className="settings-field-label">执行频率</span>
            <select
              className="settings-input settings-select"
              value={form.preset}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  preset: event.target.value as AutomationSchedulePreset
                }))
              }
            >
              <option value="hourly">每小时</option>
              <option value="daily">每天</option>
              <option value="weekdays">工作日</option>
              <option value="weekly">每周</option>
              <option value="custom">自定义</option>
            </select>
          </label>

          {(form.preset === "daily" || form.preset === "weekdays" || form.preset === "weekly") ? (
            <label className="settings-field">
              <span className="settings-field-label">执行时间</span>
              <input
                className="settings-input"
                type="time"
                value={form.time}
                onChange={(event) => setForm((current) => ({ ...current, time: event.target.value }))}
              />
            </label>
          ) : null}

          {form.preset === "weekly" ? (
            <label className="settings-field">
              <span className="settings-field-label">执行日</span>
              <select
                className="settings-input settings-select"
                value={String(form.weekday)}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    weekday: Number.parseInt(event.target.value, 10)
                  }))
                }
              >
                <option value="1">周一</option>
                <option value="2">周二</option>
                <option value="3">周三</option>
                <option value="4">周四</option>
                <option value="5">周五</option>
                <option value="6">周六</option>
                <option value="0">周日</option>
              </select>
            </label>
          ) : null}

          {form.preset === "custom" ? (
            <label className="settings-field">
              <span className="settings-field-label">执行间隔（分钟）</span>
              <input
                className="settings-input"
                type="number"
                min="15"
                step="15"
                value={form.customIntervalMinutes}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    customIntervalMinutes: event.target.value
                  }))
                }
              />
            </label>
          ) : null}
        </div>

        <div className="skills-library-footer automation-editor-actions">
          <button type="button" className="secondary-button" onClick={onClose} disabled={isSaving}>
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={isSaving || !form.name.trim() || !form.prompt.trim() || !form.workspaceId}
            onClick={() => void onSubmit(form)}
          >
            {isSaving ? "保存中..." : "保存"}
          </button>
        </div>
      </section>
    </div>
  );
}

export function AutomationCenter({ onOpenSession }: AutomationCenterProps) {
  const workspace = usePaopaoSelector((state) => state.workspace);
  const sidebar = usePaopaoSelector((state) => state.sidebar);
  const actions = usePaopaoActions();
  const workspaces = useMemo(() => sidebar.groups.map((group) => group.workspace), [sidebar.groups]);
  const [automations, setAutomations] = useState<AutomationSnapshot[]>([]);
  const [runs, setRuns] = useState<Record<string, AutomationRunSnapshot[]>>({});
  const [selectedAutomationId, setSelectedAutomationId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [editorState, setEditorState] = useState<{
    mode: "create" | "edit";
    automation: AutomationSnapshot | null;
    draft: AutomationFormState;
  } | null>(null);

  const selectedAutomation =
    automations.find((automation) => automation.id === selectedAutomationId) ??
    automations[0] ??
    null;

  async function loadAutomations(): Promise<void> {
    setIsLoading(true);
    try {
      const nextAutomations = await window.paopao.listAutomations();
      setAutomations(nextAutomations);
      setSelectedAutomationId((current) => {
        if (current && nextAutomations.some((automation) => automation.id === current)) {
          return current;
        }
        return nextAutomations[0]?.id ?? null;
      });

      const nextRunsEntries = await Promise.all(
        nextAutomations.map(async (automation) => [
          automation.id,
          await window.paopao.listAutomationRuns({ automationId: automation.id })
        ] as const)
      );
      setRuns(Object.fromEntries(nextRunsEntries));
    } finally {
      setIsLoading(false);
    }
  }

  useEffect(() => {
    void loadAutomations();
    const timer = window.setInterval(() => {
      void loadAutomations();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const selectedRuns = selectedAutomation ? runs[selectedAutomation.id] ?? [] : [];

  async function handleSubmitEditor(form: AutomationFormState): Promise<void> {
    setIsSaving(true);
    try {
      if (editorState?.mode === "edit" && editorState.automation) {
        await window.paopao.updateAutomation({
          automationId: editorState.automation.id,
          name: form.name.trim(),
          prompt: form.prompt.trim(),
          schedule: buildScheduleFromForm(form),
          status: form.status
        });
      } else {
        await window.paopao.createAutomation({
          workspaceId: form.workspaceId,
          name: form.name.trim(),
          prompt: form.prompt.trim(),
          schedule: buildScheduleFromForm(form),
          status: form.status
        });
      }

      setEditorState(null);
      await loadAutomations();
    } finally {
      setIsSaving(false);
    }
  }

  async function handleToggleStatus(automation: AutomationSnapshot): Promise<void> {
    await window.paopao.updateAutomation({
      automationId: automation.id,
      status: automation.status === "active" ? "paused" : "active"
    });
    await loadAutomations();
  }

  async function handleTriggerNow(automation: AutomationSnapshot): Promise<void> {
    await window.paopao.triggerAutomationNow({ automationId: automation.id });
    await loadAutomations();
  }

  async function handleDelete(automation: AutomationSnapshot): Promise<void> {
    await window.paopao.deleteAutomation({ automationId: automation.id });
    await loadAutomations();
  }

  async function openAutomationSession(run: AutomationRunSnapshot): Promise<void> {
    if (!run.sessionId) {
      return;
    }
    await actions.setWorkspaceSessionListMode(run.workspaceId, "automation");
    await actions.selectSession(run.workspaceId, run.sessionId);
    onOpenSession();
  }

  return (
    <section className="panel automation-center">
      <div className="panel-header automation-center-header">
        <div>
          <div className="eyebrow">自动化</div>
          <h2>自动化</h2>
          <p className="automation-center-copy">通过定时唤醒智能体，持续处理重复性任务。</p>
        </div>
        <button
          type="button"
          className="primary-button"
          onClick={() =>
            setEditorState({
              mode: "create",
              automation: null,
              draft: scheduleToFormState(null, workspace?.id ?? workspaces[0]?.id ?? null)
            })
          }
          disabled={workspaces.length === 0}
        >
          新建自动化
        </button>
      </div>

      <div className="automation-templates">
        {AUTOMATION_TEMPLATES.map((template) => (
          <button
            key={template.id}
            type="button"
            className="automation-template-card"
            onClick={() =>
              setEditorState({
                mode: "create",
                automation: null,
                draft: {
                  ...scheduleToFormState(null, workspace?.id ?? workspaces[0]?.id ?? null),
                  name: template.title,
                  prompt: template.prompt,
                  preset: template.preset
                }
              })
            }
          >
            <div className="automation-template-title">{template.title}</div>
            <p>{template.description}</p>
          </button>
        ))}
      </div>

      <div className="automation-center-grid">
        <div className="automation-list-pane">
          <div className="automation-pane-header">
            <span className="section-label">我的自动化</span>
            <span className="automation-count">{automations.length} 个</span>
          </div>

          {isLoading ? (
            <div className="empty-inline">正在加载自动化列表...</div>
          ) : automations.length === 0 ? (
            <div className="empty-inline">还没有自动化，先从上面的模板开始。</div>
          ) : (
            automations.map((automation) => (
              <button
                key={automation.id}
                type="button"
                className={`automation-list-item ${selectedAutomation?.id === automation.id ? "selected" : ""}`}
                onClick={() => setSelectedAutomationId(automation.id)}
              >
                <div className="automation-list-title-row">
                  <span className="automation-list-title">{automation.name}</span>
                    <span className={`settings-badge ${automation.status === "active" ? "active" : "planned"}`}>
                    {formatAutomationStatus(automation.status)}
                  </span>
                </div>
                <div className="automation-list-meta">
                  <span>{workspaceLabel(workspaces, automation.workspaceId)}</span>
                  <span>{formatSchedule(automation.schedule)}</span>
                </div>
                <div className="automation-list-footer">
                    <span>下次执行：{formatDateTime(automation.nextRunAt)}</span>
                </div>
              </button>
            ))
          )}
        </div>

        <div className="automation-detail-pane">
          {!selectedAutomation ? (
            <div className="empty-inline">选择一个自动化查看详情。</div>
          ) : (
            <>
              <div className="automation-detail-card">
                <div className="automation-detail-top">
                  <div>
                    <div className="automation-detail-title-row">
                      <h3>{selectedAutomation.name}</h3>
                    </div>
                    <div className="automation-detail-meta">
                      <span>{workspaceLabel(workspaces, selectedAutomation.workspaceId)}</span>
                      <span>{formatSchedule(selectedAutomation.schedule)}</span>
                      <span>下次执行：{formatDateTime(selectedAutomation.nextRunAt)}</span>
                    </div>
                  </div>
                  <div className="automation-detail-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => void handleTriggerNow(selectedAutomation)}
                    >
                      立即执行
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() =>
                        setEditorState({
                          mode: "edit",
                          automation: selectedAutomation,
                          draft: scheduleToFormState(selectedAutomation, selectedAutomation.workspaceId)
                        })
                      }
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => void handleToggleStatus(selectedAutomation)}
                    >
                      {selectedAutomation.status === "active" ? "暂停" : "启用"}
                    </button>
                    <button
                      type="button"
                      className="secondary-button danger"
                      onClick={() => void handleDelete(selectedAutomation)}
                    >
                      删除
                    </button>
                  </div>
                </div>

                <p className="automation-detail-prompt">{selectedAutomation.prompt}</p>
              </div>

              <div className="automation-detail-card">
                <div className="automation-pane-header">
                  <span className="section-label">运行记录</span>
                  <span className="automation-count">{selectedRuns.length} 条</span>
                </div>
                {selectedRuns.length === 0 ? (
                  <div className="empty-inline">还没有运行记录。</div>
                ) : (
                  <div className="automation-run-list">
                    {selectedRuns.map((run) => (
                      <div key={run.id} className="automation-run-item">
                        <div className="automation-run-top">
                          <div className="automation-run-meta">
                            <span className={`settings-badge ${run.status === "completed" ? "active" : run.status === "failed" ? "danger" : "planned"}`}>
                              {formatAutomationRunStatus(run.status)}
                            </span>
                            <span>{formatAutomationRunTrigger(run.trigger)}</span>
                            <span>{formatDateTime(run.createdAt)}</span>
                          </div>
                          {run.sessionId ? (
                            <button
                              type="button"
                              className="secondary-button"
                              onClick={() => void openAutomationSession(run)}
                            >
                              打开会话
                            </button>
                          ) : null}
                        </div>
                        <div className="automation-run-summary">{run.summary ?? run.errorText ?? "暂无摘要"}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {editorState ? (
        <AutomationEditor
          workspaces={workspaces}
          initialState={editorState.draft}
          isSaving={isSaving}
          title={editorState.mode === "edit" ? "编辑自动化" : "新建自动化"}
          onClose={() => setEditorState(null)}
          onSubmit={handleSubmitEditor}
        />
      ) : null}
    </section>
  );
}
