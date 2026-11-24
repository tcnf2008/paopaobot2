import { useEffect, useRef, useState } from "react";
import type { AppAccessPermission, AppSettings, CustomInstructionsPreviewSnapshot } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";

type SettingsPanelProps = {
  onClose: () => void;
};

type SettingsDraft = {
  accessPermission: AppAccessPermission;
  llmBaseUrl: string;
  llmApiKey: string;
  modelChoice: string;
  customModel: string;
  llmContextWindowTokens: string;
  llmMaxOutputTokens: string;
  maxToolIterations: string;
};

const MODEL_PRESETS = ["astron-code-latest", "gpt-5", "gpt-4.1", "qwen3.6-plus"] as const;

const accessPermissionOptions: Array<{
  value: AppAccessPermission;
  title: string;
  description: string;
  risk: string;
}> = [
  {
    value: "workspace_only",
    title: "仅限工作区",
    description: "Read / Edit / Write / Grep / Glob 以及受控 Bash 只会限制在当前工作区内。",
    risk: "推荐默认值。运行时会阻止越界访问。"
  },
  {
    value: "full_disk_access",
    title: "完整磁盘访问",
    description: "Agent 可以访问和修改机器上的任意文件，不仅限于当前工作区。",
    risk: "高风险。仅在需要跨仓库或系统级文件访问时启用。"
  }
];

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
    accessPermission: settings.accessPermission,
    llmBaseUrl: settings.llmBaseUrl,
    llmApiKey: settings.llmApiKey,
    modelChoice,
    customModel: modelChoice === "custom" ? settings.llmModel : "",
    llmContextWindowTokens: String(settings.llmContextWindowTokens),
    llmMaxOutputTokens: String(settings.llmMaxOutputTokens),
    maxToolIterations: String(settings.maxToolIterations)
  };
}

export function SettingsPanel({ onClose }: SettingsPanelProps) {
  const settings = usePaopaoSelector((state) => state.appSettings);
  const actions = usePaopaoActions();
  const [draft, setDraft] = useState<SettingsDraft>(() => buildDraft(settings));
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveChainRef = useRef(Promise.resolve(true));
  const saveTimerRef = useRef<number | null>(null);
  const saveActionRef = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  const closeActionRef = useRef<() => Promise<void>>(() => Promise.resolve());

  const trimmedBaseUrl = draft.llmBaseUrl.trim();
  const trimmedApiKey = draft.llmApiKey.trim();
  const resolvedModel = draft.modelChoice === "custom" ? draft.customModel.trim() : draft.modelChoice;
  const parsedContextWindowTokens = parsePositiveInt(draft.llmContextWindowTokens);
  const parsedMaxOutputTokens = parsePositiveInt(draft.llmMaxOutputTokens);
  const parsedMaxToolIterations = parsePositiveInt(draft.maxToolIterations);
  const isModelValid = resolvedModel.length > 0;
  const hasUnsavedChanges =
    draft.accessPermission !== settings.accessPermission ||
    trimmedBaseUrl !== settings.llmBaseUrl.trim() ||
    trimmedApiKey !== settings.llmApiKey.trim() ||
    resolvedModel !== settings.llmModel ||
    draft.llmContextWindowTokens !== String(settings.llmContextWindowTokens) ||
    draft.llmMaxOutputTokens !== String(settings.llmMaxOutputTokens) ||
    draft.maxToolIterations !== String(settings.maxToolIterations);
  const canSaveDraft =
    hasUnsavedChanges &&
    trimmedBaseUrl.length > 0 &&
    trimmedApiKey.length > 0 &&
    isModelValid &&
    parsedContextWindowTokens !== null &&
    parsedMaxOutputTokens !== null &&
    parsedMaxToolIterations !== null;
  const saveSignature = [
    draft.accessPermission,
    trimmedBaseUrl,
    trimmedApiKey,
    draft.modelChoice,
    draft.customModel.trim(),
    draft.llmContextWindowTokens,
    draft.llmMaxOutputTokens,
    draft.maxToolIterations,
    settings.accessPermission,
    settings.llmBaseUrl.trim(),
    settings.llmApiKey.trim(),
    settings.llmModel,
    String(settings.llmContextWindowTokens),
    String(settings.llmMaxOutputTokens),
    String(settings.maxToolIterations),
    String(settings.isTaskPanelCollapsed)
  ].join("\u0000");

  const [preview, setPreview] = useState<CustomInstructionsPreviewSnapshot | null>(null);

  const refreshPreview = async () => {
    try {
      const result = await window.paopao.readCustomInstructionsPreview();
      setPreview(result);
    } catch {
      setPreview(null);
    }
  };

  useEffect(() => {
    void refreshPreview();

    const handleFocus = () => {
      void refreshPreview();
    };
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
    };
  }, []);

  const handleOpenExternal = async () => {
    try {
      await window.paopao.openInstructionsFile();
      await refreshPreview();
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, []);

  function buildSavePayload(): Partial<AppSettings> | null {
    if (
      !canSaveDraft ||
      parsedContextWindowTokens === null ||
      parsedMaxOutputTokens === null ||
      parsedMaxToolIterations === null
    ) {
      return null;
    }

    return {
      accessPermission: draft.accessPermission,
      llmBaseUrl: trimmedBaseUrl,
      llmApiKey: trimmedApiKey,
      llmModel: resolvedModel,
      llmContextWindowTokens: parsedContextWindowTokens,
      llmMaxOutputTokens: parsedMaxOutputTokens,
      maxToolIterations: parsedMaxToolIterations,
      isTaskPanelCollapsed: settings.isTaskPanelCollapsed
    };
  }

  saveActionRef.current = async () => {
    const nextSave = saveChainRef.current.then(async () => {
      const payload = buildSavePayload();
      if (!payload) {
        setSaveError("请检查设置项。");
        return false;
      }

      setIsSaving(true);
      setSaveError(null);

      try {
        await actions.updateAppSettings(payload);
        return true;
      } catch {
        setSaveError("设置保存失败。");
        return false;
      } finally {
        setIsSaving(false);
      }
    });

    saveChainRef.current = nextSave.catch(() => false);
    return nextSave;
  };

  closeActionRef.current = async () => {
    if (!hasUnsavedChanges) {
      onClose();
      return;
    }

    if (!canSaveDraft) {
      setSaveError("请检查设置项。");
      return;
    }

    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    const saved = await saveActionRef.current();
    if (saved) {
      onClose();
    }
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        void closeActionRef.current();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    if (!canSaveDraft) {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      return;
    }

    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }

    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void saveActionRef.current();
    }, 1_000);

    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [canSaveDraft, saveSignature]);

  return (
    <div className="settings-backdrop" role="presentation" onClick={() => void closeActionRef.current()}>
      <section
        className="settings-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="settings-panel-header">
          <div>
            <div className="eyebrow">应用设置</div>
            <h2 id="settings-title">设置</h2>
            <p className="settings-panel-copy">
              在这里修改全局应用设置。大模型连接信息会写入用户主目录下的
              <code>.paopao/app-settings.json</code>。
            </p>
          </div>
          <button className="icon-button" type="button" aria-label="关闭设置" onClick={() => void closeActionRef.current()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <div className="section-label">当前</div>
              <h3>访问权限</h3>
            </div>
            <span className={`settings-badge ${draft.accessPermission === "full_disk_access" ? "danger" : "active"}`}>
              {draft.accessPermission === "full_disk_access" ? "高风险" : "默认"}
            </span>
          </div>
          <p className="settings-section-copy">
            这是应用级策略，不会随着工作区切换而变化。
          </p>
          <div className="settings-option-list">
            {accessPermissionOptions.map((option) => {
              const checked = draft.accessPermission === option.value;

              return (
                <label
                  key={option.value}
                  className={`settings-option-card ${checked ? "selected" : ""} ${
                    option.value === "full_disk_access" ? "danger" : ""
                  }`}
                >
                  <input
                    type="radio"
                    name="access-permission"
                    value={option.value}
                    checked={checked}
                    disabled={isSaving}
                    onChange={() => {
                      setSaveError(null);
                      setDraft((current) => ({ ...current, accessPermission: option.value }));
                    }}
                  />
                  <div className="settings-option-body">
                    <div className="settings-option-title-row">
                      <span className="settings-option-title">{option.title}</span>
                      <span className={`settings-badge ${option.value === "full_disk_access" ? "danger" : "active"}`}>
                        {option.value === "full_disk_access" ? "危险" : "推荐"}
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
              <div className="section-label">指令与偏好</div>
              <h3>全局自定义指令</h3>
            </div>
            <span
              className={`settings-badge ${
                preview?.exists &&
                preview.content.trim() &&
                !preview.content.includes("PaoPao Agent 的全局指导原则（~/.paopao/AGENTS.md）")
                  ? "active"
                  : ""
              }`}
            >
              {!preview?.exists
                ? "未创建"
                : !preview.content.trim()
                  ? "文件为空"
                  : preview.content.includes("PaoPao Agent 的全局指导原则（~/.paopao/AGENTS.md）")
                    ? "待编辑 (仅模板)"
                    : "已生效"}
            </span>
          </div>
          <p className="settings-section-copy">
            为所有会话注入全局统一的工作准则、角色设定与开发约定（类似 GEMINI.md / CLAUDE.md）。
          </p>

          <div style={{ marginTop: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "12px",
                padding: "14px 16px",
                borderRadius: "14px",
                background: "rgba(9, 14, 28, 0.7)",
                border: "1px solid rgba(148, 163, 184, 0.16)"
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <span style={{ fontSize: "11px", color: "#8fa3c7", letterSpacing: "0.04em", textTransform: "uppercase" }}>
                  规则文件路径
                </span>
                <code style={{ color: "#f8fafc", fontSize: "13px", fontWeight: 500 }}>
                  ~/.paopao/AGENTS.md
                </code>
              </div>
              <button
                type="button"
                className="text-button"
                style={{
                  height: "36px",
                  padding: "0 16px",
                  border: "1px solid rgba(148, 163, 184, 0.25)",
                  borderRadius: "10px",
                  background: "rgba(15, 23, 42, 0.8)",
                  color: "#38bdf8",
                  cursor: "pointer",
                  fontSize: "12px",
                  fontWeight: 500
                }}
                onClick={handleOpenExternal}
              >
                {preview?.exists ? "在外部编辑器中编辑" : "创建并打开文件"}
              </button>
            </div>

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                fontSize: "11px",
                color: "#64748b"
              }}
            >
              <span>
                {preview?.exists && preview.content.trim()
                  ? `行数: ${preview.content.split("\n").length} | 字符数: ${preview.characterCount} | 预估消耗 ~${Math.ceil(preview.characterCount / 3.5)} tokens`
                  : "提示：只要该文件存在且包含有效内容，Agent 将在每轮会话中自动遵循；若清空或删除则不注入任何额外指令。"}
              </span>
            </div>

            {preview?.exists && preview.content.trim() ? (
              <div className="settings-field">
                <span className="settings-field-label">当前规则预览</span>
                <div
                  style={{
                    maxHeight: "150px",
                    overflowY: "auto",
                    background: "rgba(0, 0, 0, 0.4)",
                    border: "1px solid rgba(148, 163, 184, 0.14)",
                    borderRadius: "12px",
                    padding: "10px 14px",
                    fontSize: "12px",
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                    color: "#cbd5e1",
                    whiteSpace: "pre-wrap",
                    lineHeight: 1.5
                  }}
                >
                  {preview.content}
                </div>
              </div>
            ) : null}
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <div className="section-label">大模型</div>
              <h3>模型连接</h3>
            </div>
            <span className="settings-badge active">可编辑</span>
          </div>
          <p className="settings-section-copy">
            这项配置控制运行时使用哪个模型服务，以及上下文窗口和输出令牌预算。
          </p>

          <div className="settings-form-grid">
            <label className="settings-field">
              <span className="settings-field-label">基础地址</span>
              <input
                className="settings-input"
                type="text"
                placeholder="https://api.openai.com/v1"
                value={draft.llmBaseUrl}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((current) => ({ ...current, llmBaseUrl: event.target.value }));
                }}
                disabled={isSaving}
              />
            </label>

            <label className="settings-field">
              <span className="settings-field-label">API 密钥</span>
              <input
                className="settings-input"
                type="password"
                placeholder="sk-..."
                value={draft.llmApiKey}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((current) => ({ ...current, llmApiKey: event.target.value }));
                }}
                disabled={isSaving}
                autoComplete="off"
              />
            </label>

            <label className="settings-field">
              <span className="settings-field-label">模型</span>
              <select
                className="settings-input settings-select"
                value={draft.modelChoice}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((current) => ({
                    ...current,
                    modelChoice: event.target.value,
                    customModel: event.target.value === "custom" ? current.customModel : ""
                  }));
                }}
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
                <span className="settings-field-label">自定义模型名</span>
                <input
                  className="settings-input"
                  type="text"
                  placeholder="your-model-name"
                  value={draft.customModel}
                  onChange={(event) => {
                    setSaveError(null);
                    setDraft((current) => ({ ...current, customModel: event.target.value }));
                  }}
                  disabled={isSaving}
                />
              </label>
            ) : null}

            <label className="settings-field">
              <span className="settings-field-label">上下文窗口</span>
              <input
                className="settings-input"
                type="number"
                min={1024}
                step={1024}
                value={draft.llmContextWindowTokens}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((current) => ({ ...current, llmContextWindowTokens: event.target.value }));
                }}
                disabled={isSaving}
              />
            </label>

            <label className="settings-field">
              <span className="settings-field-label">输出令牌上限</span>
              <input
                className="settings-input"
                type="number"
                min={128}
                step={128}
                value={draft.llmMaxOutputTokens}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((current) => ({ ...current, llmMaxOutputTokens: event.target.value }));
                }}
                disabled={isSaving}
              />
            </label>

            <label className="settings-field">
              <span className="settings-field-label">每次问答处理次数</span>
              <input
                className="settings-input"
                type="number"
                min={1}
                step={1}
                value={draft.maxToolIterations}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((current) => ({ ...current, maxToolIterations: event.target.value }));
                }}
                disabled={isSaving}
              />
            </label>
          </div>

          <div className="settings-actions">
            <div className="settings-hint">
              {isSaving
                ? "正在保存设置..."
                : hasUnsavedChanges
                  ? canSaveDraft
                    ? "内容将在 1 秒后自动保存。"
                    : "请检查设置项。"
                  : "所有设置都已保存。"}
            </div>
            {saveError ? (
              <div className="settings-error" role="alert">
                {saveError}
              </div>
            ) : null}
          </div>
        </div>
      </section>
    </div>
  );
}
