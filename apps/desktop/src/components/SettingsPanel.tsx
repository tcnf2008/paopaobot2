import { useEffect, useState } from "react";
import type { AppAccessPermission, AppSettings } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";

type SettingsPanelProps = {
  onClose: () => void;
};

type PlannedSetting = {
  title: string;
  description: string;
};

type SettingsDraft = {
  llmBaseUrl: string;
  llmApiKey: string;
  modelChoice: string;
  customModel: string;
  llmContextWindowTokens: string;
  llmMaxOutputTokens: string;
};

const MODEL_PRESETS = ["astron-code-latest", "gpt-5", "gpt-4.1", "qwen3.6-plus"] as const;

const plannedSettingGroups: Array<{ title: string; items: PlannedSetting[] }> = [
  {
    title: "安全与访问",
    items: [
      {
        title: "危险 Shell 操作二次确认",
        description: "对 rm、mv、大范围 chmod 等高风险命令增加额外确认。"
      },
      {
        title: "跨 Workspace Sidechain",
        description: "遇到外部仓库路径时，自动建议切换 workspace 或新建 sidechain。"
      }
    ]
  },
  {
    title: "界面与交互",
    items: [
      {
        title: "默认侧边栏状态",
        description: "启动时默认展开或折叠侧边栏。"
      },
      {
        title: "自动滚动策略",
        description: "控制新消息到达时是否自动滚动到底部。"
      }
    ]
  },
  {
    title: "存储与记忆",
    items: [
      {
        title: "自动 Memory 提取",
        description: "控制会话内容在什么条件下沉淀为长期记忆。"
      },
      {
        title: "Tool Output 压缩阈值",
        description: "限制超长工具输出被持久化和展示的阈值。"
      }
    ]
  },
  {
    title: "模型能力",
    items: [
      {
        title: "模型配置",
        description: "后续可以扩展更多模型相关能力，但这次先只保留 LLM 连接与预算设置。"
      },
      {
        title: "推理策略",
        description: "支持模型、上下文窗口与输出上限的不同组合。"
      }
    ]
  }
];

const accessPermissionOptions: Array<{
  value: AppAccessPermission;
  title: string;
  description: string;
  risk: string;
}> = [
  {
    value: "workspace_only",
    title: "仅访问当前 workspace",
    description: "Read/Edit/Write/Grep/Glob 以及受控 Bash 仅能访问当前 workspace 内路径。",
    risk: "推荐默认值，越界访问会被 runtime 拦截。"
  },
  {
    value: "full_disk_access",
    title: "完全访问权限",
    description: "允许 agent 访问和修改整台电脑上的任意文件，不再局限于当前 workspace。",
    risk: "高风险，仅在明确需要跨仓库或系统级文件操作时启用。"
  }
];

function isHighRiskPermission(value: AppAccessPermission): boolean {
  return value === "full_disk_access";
}

function parsePositiveInt(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isKnownModel(value: string): boolean {
  return MODEL_PRESETS.includes(value as (typeof MODEL_PRESETS)[number]);
}

function buildDraft(settings: AppSettings): SettingsDraft {
  const modelChoice = isKnownModel(settings.llmModel) ? settings.llmModel : "custom";

  return {
    llmBaseUrl: settings.llmBaseUrl,
    llmApiKey: settings.llmApiKey,
    modelChoice,
    customModel: modelChoice === "custom" ? settings.llmModel : "",
    llmContextWindowTokens: String(settings.llmContextWindowTokens),
    llmMaxOutputTokens: String(settings.llmMaxOutputTokens)
  };
}

export function SettingsPanel({ onClose }: SettingsPanelProps) {
  const settings = usePaopaoSelector((state) => state.appSettings);
  const actions = usePaopaoActions();
  const [draft, setDraft] = useState<SettingsDraft>(() => buildDraft(settings));
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    setDraft(buildDraft(settings));
  }, [settings]);

  const resolvedModel = draft.modelChoice === "custom" ? draft.customModel.trim() : draft.modelChoice;
  const parsedContextWindowTokens = parsePositiveInt(draft.llmContextWindowTokens);
  const parsedMaxOutputTokens = parsePositiveInt(draft.llmMaxOutputTokens);
  const isModelValid = resolvedModel.length > 0;
  const isReadyToSave =
    !isSaving &&
    draft.llmBaseUrl.trim().length > 0 &&
    draft.llmApiKey.trim().length > 0 &&
    isModelValid &&
    parsedContextWindowTokens !== null &&
    parsedMaxOutputTokens !== null;
  const isDirty =
    draft.llmBaseUrl.trim() !== settings.llmBaseUrl.trim() ||
    draft.llmApiKey.trim() !== settings.llmApiKey.trim() ||
    resolvedModel !== settings.llmModel ||
    (parsedContextWindowTokens !== null &&
      parsedMaxOutputTokens !== null &&
      (parsedContextWindowTokens !== settings.llmContextWindowTokens ||
        parsedMaxOutputTokens !== settings.llmMaxOutputTokens));

  async function handleAccessPermissionChange(value: AppAccessPermission): Promise<void> {
    if (value === settings.accessPermission || isSaving) {
      return;
    }

    setIsSaving(true);
    try {
      await actions.updateAppSettings({
        accessPermission: value
      });
    } finally {
      setIsSaving(false);
    }
  }

  async function handleSaveModelSettings(): Promise<void> {
    if (!isReadyToSave) {
      return;
    }

    setIsSaving(true);
    try {
      await actions.updateAppSettings({
        llmBaseUrl: draft.llmBaseUrl.trim(),
        llmApiKey: draft.llmApiKey.trim(),
        llmModel: resolvedModel,
        llmContextWindowTokens: parsedContextWindowTokens,
        llmMaxOutputTokens: parsedMaxOutputTokens
      });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <div className="settings-backdrop" role="presentation" onClick={onClose}>
      <section
        className="settings-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="settings-panel-header">
          <div>
            <div className="eyebrow">应用配置</div>
            <h2 id="settings-title">Settings</h2>
            <p className="settings-panel-copy">
              这里修改全局应用配置。LLM 的 baseURL、API key 和 model 会写入
              <code>C:\\Users\\whp\\.paopao\\app-settings.json</code>，并在下一次请求时生效。
            </p>
          </div>
          <button className="icon-button" type="button" aria-label="Close settings" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <div className="section-label">已生效</div>
              <h3>访问权限</h3>
            </div>
            <span className={`settings-badge ${isHighRiskPermission(settings.accessPermission) ? "danger" : "active"}`}>
              {settings.accessPermission === "full_disk_access" ? "高风险" : "默认"}
            </span>
          </div>
          <p className="settings-section-copy">
            这是应用级策略，不跟随 workspace 切换。切换后，后续工具执行会按新权限边界运行。
          </p>
          <div className="settings-option-list">
            {accessPermissionOptions.map((option) => {
              const checked = settings.accessPermission === option.value;

              return (
                <label
                  key={option.value}
                  className={`settings-option-card ${checked ? "selected" : ""} ${
                    isHighRiskPermission(option.value) ? "danger" : ""
                  }`}
                >
                  <input
                    type="radio"
                    name="access-permission"
                    value={option.value}
                    checked={checked}
                    disabled={isSaving}
                    onChange={() => void handleAccessPermissionChange(option.value)}
                  />
                  <div className="settings-option-body">
                    <div className="settings-option-title-row">
                      <span className="settings-option-title">{option.title}</span>
                      <span className={`settings-badge ${isHighRiskPermission(option.value) ? "danger" : "active"}`}>
                        {isHighRiskPermission(option.value) ? "危险" : "推荐"}
                      </span>
                    </div>
                    <p>{option.description}</p>
                    <div className="settings-option-risk">{option.risk}</div>
                  </div>
                </label>
              );
            })}
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <div className="section-label">LLM</div>
              <h3>模型连接配置</h3>
            </div>
            <span className="settings-badge active">Editable</span>
          </div>
          <p className="settings-section-copy">
            这部分决定 runtime 连接哪个模型服务，以及上下文窗口和输出 token 的预算。
          </p>

          <div className="settings-form-grid">
            <label className="settings-field">
              <span className="settings-field-label">Base URL</span>
              <input
                className="settings-input"
                type="text"
                placeholder="https://api.openai.com/v1"
                value={draft.llmBaseUrl}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, llmBaseUrl: event.target.value }))
                }
                disabled={isSaving}
              />
            </label>

            <label className="settings-field">
              <span className="settings-field-label">API Key</span>
              <input
                className="settings-input"
                type="password"
                placeholder="sk-..."
                value={draft.llmApiKey}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, llmApiKey: event.target.value }))
                }
                disabled={isSaving}
                autoComplete="off"
              />
            </label>

            <label className="settings-field">
              <span className="settings-field-label">Model</span>
              <select
                className="settings-input settings-select"
                value={draft.modelChoice}
                onChange={(event) =>
                  setDraft((current) => ({
                    ...current,
                    modelChoice: event.target.value,
                    customModel: event.target.value === "custom" ? current.customModel : ""
                  }))
                }
                disabled={isSaving}
              >
                {MODEL_PRESETS.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
                <option value="custom">自定义模型...</option>
              </select>
            </label>

            {draft.modelChoice === "custom" ? (
              <label className="settings-field">
                <span className="settings-field-label">自定义 Model 名称</span>
                <input
                  className="settings-input"
                  type="text"
                  placeholder="your-model-name"
                  value={draft.customModel}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, customModel: event.target.value }))
                  }
                  disabled={isSaving}
                />
              </label>
            ) : null}

            <label className="settings-field">
              <span className="settings-field-label">上下文窗口大小</span>
              <input
                className="settings-input"
                type="number"
                min={1024}
                step={1024}
                value={draft.llmContextWindowTokens}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, llmContextWindowTokens: event.target.value }))
                }
                disabled={isSaving}
              />
            </label>

            <label className="settings-field">
              <span className="settings-field-label">输出 token 上限</span>
              <input
                className="settings-input"
                type="number"
                min={128}
                step={128}
                value={draft.llmMaxOutputTokens}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, llmMaxOutputTokens: event.target.value }))
                }
                disabled={isSaving}
              />
            </label>
          </div>

          <div className="settings-actions">
            <div className="settings-hint">
              {isDirty ? "有未保存的修改。" : "当前表单与已保存配置一致。"}
            </div>
            <button
              className="primary-button"
              type="button"
              onClick={() => void handleSaveModelSettings()}
              disabled={!isReadyToSave}
            >
              {isSaving ? "Saving..." : "Save LLM Config"}
            </button>
          </div>
        </div>

        <div className="settings-roadmap">
          <div className="settings-section-header">
            <div>
              <div className="section-label">规划中</div>
              <h3>后续可配置项</h3>
            </div>
          </div>
          <div className="settings-roadmap-grid">
            {plannedSettingGroups.map((group) => (
              <section key={group.title} className="settings-roadmap-card">
                <div className="settings-roadmap-title-row">
                  <h4>{group.title}</h4>
                  <span className="settings-badge planned">Planned</span>
                </div>
                <div className="settings-roadmap-list">
                  {group.items.map((item) => (
                    <article key={item.title} className="settings-roadmap-item">
                      <div className="settings-roadmap-item-title">{item.title}</div>
                      <p>{item.description}</p>
                    </article>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
