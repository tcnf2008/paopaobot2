import { useEffect, useRef, useState } from "react";
import {
  createDefaultModelThinkingConfig,
  getModelDisplayName,
  THINKING_EFFORT_ORDER,
  type AppAccessPermission,
  type CustomInstructionsPreviewSnapshot,
  type LlmApiProtocol,
  type LlmModelConfig,
  type ModelThinkingConfig,
  type ThinkingEffort,
  type ThinkingProtocol
} from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";
import { McpSettingsSection } from "./McpSettingsSection";

type SettingsPanelProps = {
  onClose: () => void;
};

type ModelEditorDraft = {
  mode: "create" | "edit";
  id: string;
  name: string;
  apiProtocol: LlmApiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  contextWindowTokens: string;
  maxOutputTokens: string;
  thinkingEnabled: boolean;
  thinkingProtocol: ThinkingProtocol;
  supportedEfforts: ThinkingEffort[];
  defaultEffort: ThinkingEffort;
  budgetTokens?: ModelThinkingConfig["budgetTokens"];
  setAsDefault: boolean;
};

const MODEL_PRESETS = [
  "claude-sonnet-4-5",
  "claude-opus-4-5",
  "gpt-5",
  "gpt-4.1",
  "qwen3.6-plus",
  "astron-code-latest"
] as const;

const EFFORT_LABELS: Record<ThinkingEffort, string> = {
  off: "Off (关闭)",
  minimal: "Minimal (极低)",
  low: "Low (低)",
  medium: "Medium (中)",
  high: "High (高)",
  max: "Max (极高)"
};

const API_PROTOCOL_LABELS: Record<LlmApiProtocol, string> = {
  auto: "自动识别",
  openai_compatible: "OpenAI 兼容",
  anthropic: "Anthropic"
};

const THINKING_PROTOCOL_LABELS: Record<ThinkingProtocol, string> = {
  auto: "自动适配 (Auto)",
  openai_reasoning_effort: "OpenAI reasoning_effort",
  anthropic_budget: "Anthropic budget_tokens",
  anthropic_adaptive: "Anthropic Adaptive effort",
  qwen_thinking: "Qwen enable_thinking",
  glm_thinking: "GLM thinking"
};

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

function createModelId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `mdl_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  return `mdl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function parsePositiveInt(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function formatTokenShort(tokens: number): string {
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return String(tokens);
}

function buildCreateModelDraft(isFirstModel: boolean): ModelEditorDraft {
  const defaults = createDefaultModelThinkingConfig();
  return {
    mode: "create",
    id: createModelId(),
    name: "",
    apiProtocol: "auto",
    baseUrl: "",
    apiKey: "",
    model: "",
    contextWindowTokens: "128000",
    maxOutputTokens: "8192",
    thinkingEnabled: false,
    thinkingProtocol: defaults.protocol,
    supportedEfforts: [...defaults.supportedEfforts],
    defaultEffort: defaults.defaultEffort,
    setAsDefault: isFirstModel
  };
}

function buildEditModelDraft(model: LlmModelConfig, isDefault: boolean): ModelEditorDraft {
  const defaults = createDefaultModelThinkingConfig();
  const supportedEfforts =
    model.thinking?.supportedEfforts?.length > 0
      ? [...model.thinking.supportedEfforts]
      : [...defaults.supportedEfforts];
  const defaultEffort = supportedEfforts.includes(model.thinking?.defaultEffort)
    ? model.thinking.defaultEffort
    : supportedEfforts[0];

  return {
    mode: "edit",
    id: model.id,
    name: model.name,
    apiProtocol: model.apiProtocol ?? "auto",
    baseUrl: model.baseUrl,
    apiKey: model.apiKey,
    model: model.model,
    contextWindowTokens: String(model.contextWindowTokens),
    maxOutputTokens: String(model.maxOutputTokens),
    thinkingEnabled: Boolean(model.thinking?.enabled),
    thinkingProtocol: model.thinking?.protocol ?? "auto",
    supportedEfforts,
    defaultEffort,
    budgetTokens: model.thinking?.budgetTokens ? { ...model.thinking.budgetTokens } : undefined,
    setAsDefault: isDefault
  };
}

function buildDuplicateModelDraft(source: LlmModelConfig): ModelEditorDraft {
  const defaults = createDefaultModelThinkingConfig();
  const supportedEfforts =
    source.thinking?.supportedEfforts?.length > 0
      ? [...source.thinking.supportedEfforts]
      : [...defaults.supportedEfforts];
  const defaultEffort = supportedEfforts.includes(source.thinking?.defaultEffort)
    ? source.thinking.defaultEffort
    : supportedEfforts[0];

  return {
    mode: "create",
    id: createModelId(),
    name: `${getModelDisplayName(source)} (副本)`,
    apiProtocol: source.apiProtocol ?? "auto",
    baseUrl: source.baseUrl,
    apiKey: source.apiKey,
    model: source.model,
    contextWindowTokens: String(source.contextWindowTokens),
    maxOutputTokens: String(source.maxOutputTokens),
    thinkingEnabled: Boolean(source.thinking?.enabled),
    thinkingProtocol: source.thinking?.protocol ?? "auto",
    supportedEfforts,
    defaultEffort,
    budgetTokens: source.thinking?.budgetTokens ? { ...source.thinking.budgetTokens } : undefined,
    setAsDefault: false
  };
}

export function SettingsPanel({ onClose }: SettingsPanelProps) {
  const settings = usePaopaoSelector((state) => state.appSettings);
  const actions = usePaopaoActions();

  const [accessPermission, setAccessPermission] = useState<AppAccessPermission>(
    settings.accessPermission
  );
  const [maxToolIterations, setMaxToolIterations] = useState<string>(
    String(settings.maxToolIterations)
  );
  const [isSavingGlobal, setIsSavingGlobal] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);

  const [editorDraft, setEditorDraft] = useState<ModelEditorDraft | null>(() =>
    settings.models.length === 0 ? buildCreateModelDraft(true) : null
  );
  const [showApiKey, setShowApiKey] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [isSavingModels, setIsSavingModels] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const editorRef = useRef<HTMLDivElement | null>(null);
  const globalSaveTimerRef = useRef<number | null>(null);
  const closeActionRef = useRef<() => Promise<void>>(() => Promise.resolve());

  const [preview, setPreview] = useState<CustomInstructionsPreviewSnapshot | null>(null);

  useEffect(() => {
    setAccessPermission(settings.accessPermission);
    setMaxToolIterations(String(settings.maxToolIterations));
  }, [settings.accessPermission, settings.maxToolIterations]);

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

  useEffect(() => {
    return () => {
      if (globalSaveTimerRef.current !== null) {
        window.clearTimeout(globalSaveTimerRef.current);
      }
    };
  }, []);

  const parsedMaxToolIterations = parsePositiveInt(maxToolIterations);
  const hasGlobalChanges =
    accessPermission !== settings.accessPermission ||
    maxToolIterations !== String(settings.maxToolIterations);

  async function saveGlobalSettings(): Promise<boolean> {
    if (parsedMaxToolIterations === null) {
      setGlobalError("每次问答处理次数必须为正整数。");
      return false;
    }

    setIsSavingGlobal(true);
    setGlobalError(null);
    try {
      await actions.updateAppSettings({
        accessPermission,
        maxToolIterations: parsedMaxToolIterations
      });
      return true;
    } catch {
      setGlobalError("全局设置保存失败。");
      return false;
    } finally {
      setIsSavingGlobal(false);
    }
  }

  useEffect(() => {
    if (!hasGlobalChanges || parsedMaxToolIterations === null) {
      if (globalSaveTimerRef.current !== null) {
        window.clearTimeout(globalSaveTimerRef.current);
        globalSaveTimerRef.current = null;
      }
      return;
    }

    if (globalSaveTimerRef.current !== null) {
      window.clearTimeout(globalSaveTimerRef.current);
    }

    globalSaveTimerRef.current = window.setTimeout(() => {
      globalSaveTimerRef.current = null;
      void saveGlobalSettings();
    }, 600);

    return () => {
      if (globalSaveTimerRef.current !== null) {
        window.clearTimeout(globalSaveTimerRef.current);
        globalSaveTimerRef.current = null;
      }
    };
  }, [accessPermission, maxToolIterations, hasGlobalChanges, parsedMaxToolIterations]);

  closeActionRef.current = async () => {
    if (globalSaveTimerRef.current !== null) {
      window.clearTimeout(globalSaveTimerRef.current);
      globalSaveTimerRef.current = null;
    }

    if (hasGlobalChanges && parsedMaxToolIterations !== null) {
      await saveGlobalSettings();
    }

    onClose();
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

  const handleOpenExternal = async () => {
    try {
      await window.paopao.openInstructionsFile();
      await refreshPreview();
    } catch {
      // ignore
    }
  };

  function openEditor(draft: ModelEditorDraft): void {
    setModelError(null);
    setShowApiKey(false);
    setConfirmDeleteId(null);
    setEditorDraft(draft);
    window.requestAnimationFrame(() => {
      editorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  function toggleSupportedEffort(effort: ThinkingEffort): void {
    setEditorDraft((current) => {
      if (!current) {
        return current;
      }

      const exists = current.supportedEfforts.includes(effort);
      if (exists && current.supportedEfforts.length <= 1) {
        return current;
      }

      const nextSet = new Set(current.supportedEfforts);
      if (exists) {
        nextSet.delete(effort);
      } else {
        nextSet.add(effort);
      }

      const nextEfforts = THINKING_EFFORT_ORDER.filter((item) => nextSet.has(item));
      const nextDefaultEffort = nextEfforts.includes(current.defaultEffort)
        ? current.defaultEffort
        : nextEfforts[0];

      return {
        ...current,
        supportedEfforts: nextEfforts,
        defaultEffort: nextDefaultEffort
      };
    });
  }

  async function handleSaveModelDraft(): Promise<void> {
    if (!editorDraft || isSavingModels) {
      return;
    }

    const baseUrl = editorDraft.baseUrl.trim();
    const apiKey = editorDraft.apiKey.trim();
    const model = editorDraft.model.trim();
    const contextWindowTokens = parsePositiveInt(editorDraft.contextWindowTokens);
    const maxOutputTokens = parsePositiveInt(editorDraft.maxOutputTokens);

    if (!baseUrl) {
      setModelError("请填写基础地址（Base URL）。");
      return;
    }
    if (!apiKey) {
      setModelError("请填写 API 密钥。");
      return;
    }
    if (!model) {
      setModelError("请填写模型 ID。");
      return;
    }
    if (!contextWindowTokens || !maxOutputTokens) {
      setModelError("上下文窗口和输出令牌上限必须为正整数。");
      return;
    }
    if (maxOutputTokens >= contextWindowTokens) {
      setModelError("输出令牌上限必须小于上下文窗口大小。");
      return;
    }

    const nextModel: LlmModelConfig = {
      id: editorDraft.id,
      name: editorDraft.name.trim(),
      apiProtocol: editorDraft.apiProtocol,
      baseUrl,
      apiKey,
      model,
      contextWindowTokens,
      maxOutputTokens,
      thinking: {
        enabled: editorDraft.thinkingEnabled,
        protocol: editorDraft.thinkingProtocol,
        supportedEfforts:
          editorDraft.supportedEfforts.length > 0 ? editorDraft.supportedEfforts : ["medium"],
        defaultEffort: editorDraft.supportedEfforts.includes(editorDraft.defaultEffort)
          ? editorDraft.defaultEffort
          : editorDraft.supportedEfforts[0] ?? "medium",
        ...(editorDraft.budgetTokens ? { budgetTokens: editorDraft.budgetTokens } : {})
      }
    };

    const nextModels =
      editorDraft.mode === "edit"
        ? settings.models.map((item) => (item.id === nextModel.id ? nextModel : item))
        : [...settings.models, nextModel];

    let nextDefaultModelId = settings.defaultModelId;
    if (editorDraft.setAsDefault || !nextDefaultModelId || nextModels.length === 1) {
      nextDefaultModelId = nextModel.id;
    }

    setIsSavingModels(true);
    setModelError(null);
    try {
      await actions.updateAppSettings({
        models: nextModels,
        defaultModelId: nextDefaultModelId
      });
      setEditorDraft(null);
    } catch {
      setModelError("模型配置保存失败，请重试。");
    } finally {
      setIsSavingModels(false);
    }
  }

  async function handleSetDefaultModel(modelId: string): Promise<void> {
    if (isSavingModels || settings.defaultModelId === modelId) {
      return;
    }
    setIsSavingModels(true);
    setModelError(null);
    try {
      await actions.updateAppSettings({
        defaultModelId: modelId
      });
    } catch {
      setModelError("设置默认模型失败。");
    } finally {
      setIsSavingModels(false);
    }
  }

  async function handleDeleteModel(modelId: string): Promise<void> {
    if (isSavingModels) {
      return;
    }

    if (settings.models.length === 1 && confirmDeleteId !== modelId) {
      setConfirmDeleteId(modelId);
      return;
    }

    const nextModels = settings.models.filter((item) => item.id !== modelId);
    const nextDefaultModelId =
      settings.defaultModelId === modelId ? nextModels[0]?.id ?? null : settings.defaultModelId;

    setIsSavingModels(true);
    setModelError(null);
    setConfirmDeleteId(null);
    try {
      await actions.updateAppSettings({
        models: nextModels,
        defaultModelId: nextDefaultModelId
      });
      if (editorDraft?.id === modelId) {
        setEditorDraft(null);
      }
    } catch {
      setModelError("删除模型失败。");
    } finally {
      setIsSavingModels(false);
    }
  }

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
              在这里管理多模型连接、默认模型与全局策略。配置会持久化到用户主目录下的
              <code>.paopao/app-settings.json</code>。
            </p>
          </div>
          <button
            className="icon-button"
            type="button"
            aria-label="关闭设置"
            onClick={() => void closeActionRef.current()}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <div className="section-label">大模型</div>
              <h3>模型配置</h3>
            </div>
            <div className="settings-model-header-actions">
              <span className="settings-badge active">{settings.models.length} 个模型</span>
              <button
                type="button"
                className="settings-primary-chip-button"
                disabled={isSavingModels}
                onClick={() => openEditor(buildCreateModelDraft(settings.models.length === 0))}
              >
                + 新增模型
              </button>
            </div>
          </div>
          <p className="settings-section-copy">
            可配置多个模型并指定默认模型；新会话会优先继承上次使用的模型（无记录或被删除时使用默认模型）。支持思考强度的模型可在对话底部自由切换档位。
          </p>

          <div className="settings-model-list">
            {settings.models.length === 0 ? (
              <div className="settings-model-empty">
                暂未配置可用模型，请点击上方「+ 新增模型」添加第一个大模型配置。
              </div>
            ) : (
              settings.models.map((item) => {
                const isDefault = item.id === settings.defaultModelId;
                const isEditing = editorDraft?.mode === "edit" && editorDraft.id === item.id;
                const isConfirmingDelete = confirmDeleteId === item.id;

                return (
                  <article
                    key={item.id}
                    className={`settings-model-card ${isDefault ? "is-default" : ""} ${
                      isEditing ? "is-editing" : ""
                    }`}
                  >
                    <div className="settings-model-card-top">
                      <div className="settings-model-card-title-group">
                        <strong className="settings-model-card-name">
                          {getModelDisplayName(item)}
                        </strong>
                        {item.name.trim() && item.name.trim() !== item.model.trim() ? (
                          <code className="settings-model-card-id">{item.model}</code>
                        ) : null}
                        <span className="settings-badge">
                          {API_PROTOCOL_LABELS[item.apiProtocol ?? "auto"]}
                        </span>
                        {item.thinking?.enabled ? (
                          <span className="settings-badge active">
                            思考: {item.thinking.supportedEfforts.join(" / ")}
                          </span>
                        ) : null}
                      </div>

                      <div className="settings-model-card-actions">
                        <button
                          type="button"
                          className={`settings-mini-button settings-model-default-button ${
                            isDefault ? "is-default" : ""
                          }`}
                          disabled={isSavingModels || isDefault}
                          aria-pressed={isDefault}
                          onClick={() => void handleSetDefaultModel(item.id)}
                          title={isDefault ? "当前默认模型" : "将该模型设为默认"}
                        >
                          {isDefault ? "✓ 默认" : "设为默认"}
                        </button>
                        <button
                          type="button"
                          className="settings-mini-button"
                          disabled={isSavingModels}
                          onClick={() => openEditor(buildEditModelDraft(item, isDefault))}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="settings-mini-button"
                          disabled={isSavingModels}
                          onClick={() => openEditor(buildDuplicateModelDraft(item))}
                          title="复用该模型的地址、密钥与协议创建新模型"
                        >
                          复制
                        </button>
                        <button
                          type="button"
                          className={`settings-mini-button danger ${isConfirmingDelete ? "confirm" : ""}`}
                          disabled={isSavingModels}
                          onClick={() => void handleDeleteModel(item.id)}
                        >
                          {isConfirmingDelete ? "确认删除" : "删除"}
                        </button>
                      </div>
                    </div>

                    <div className="settings-model-card-meta">
                      <span>{item.baseUrl}</span>
                      <span>
                        上下文 {formatTokenShort(item.contextWindowTokens)} · 输出上限{" "}
                        {formatTokenShort(item.maxOutputTokens)}
                      </span>
                    </div>
                  </article>
                );
              })
            )}
          </div>

          {editorDraft ? (
            <div ref={editorRef} className="settings-model-editor">
              <div className="settings-model-editor-header">
                <h4>{editorDraft.mode === "create" ? "新增模型" : "编辑模型"}</h4>
                <button
                  type="button"
                  className="settings-mini-button"
                  disabled={isSavingModels}
                  onClick={() => {
                    setEditorDraft(null);
                    setModelError(null);
                  }}
                >
                  取消
                </button>
              </div>

              <div className="settings-form-grid">
                <label className="settings-field">
                  <span className="settings-field-label">显示名称（选填）</span>
                  <input
                    className="settings-input"
                    type="text"
                    placeholder="例如：Claude Sonnet 4.5"
                    value={editorDraft.name}
                    onChange={(event) => {
                      setModelError(null);
                      setEditorDraft((current) =>
                        current ? { ...current, name: event.target.value } : current
                      );
                    }}
                    disabled={isSavingModels}
                  />
                </label>

                <label className="settings-field">
                  <span className="settings-field-label">API 协议</span>
                  <select
                    className="settings-input settings-select"
                    value={editorDraft.apiProtocol}
                    onChange={(event) => {
                      setModelError(null);
                      setEditorDraft((current) =>
                        current
                          ? { ...current, apiProtocol: event.target.value as LlmApiProtocol }
                          : current
                      );
                    }}
                    disabled={isSavingModels}
                  >
                    <option value="auto">自动识别 (Auto)</option>
                    <option value="openai_compatible">OpenAI 兼容 (/chat/completions)</option>
                    <option value="anthropic">Anthropic Messages (/v1/messages)</option>
                  </select>
                </label>

                <label className="settings-field">
                  <span className="settings-field-label">基础地址（Base URL）</span>
                  <input
                    className="settings-input"
                    type="text"
                    placeholder="https://api.openai.com/v1"
                    value={editorDraft.baseUrl}
                    onChange={(event) => {
                      setModelError(null);
                      setEditorDraft((current) =>
                        current ? { ...current, baseUrl: event.target.value } : current
                      );
                    }}
                    disabled={isSavingModels}
                  />
                </label>

                <label className="settings-field">
                  <span className="settings-field-label">API 密钥</span>
                  <div className="settings-secret-input-row">
                    <input
                      className="settings-input"
                      type={showApiKey ? "text" : "password"}
                      placeholder="sk-..."
                      value={editorDraft.apiKey}
                      onChange={(event) => {
                        setModelError(null);
                        setEditorDraft((current) =>
                          current ? { ...current, apiKey: event.target.value } : current
                        );
                      }}
                      disabled={isSavingModels}
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="settings-mini-button"
                      onClick={() => setShowApiKey((current) => !current)}
                    >
                      {showApiKey ? "隐藏" : "显示"}
                    </button>
                  </div>
                </label>

                <label className="settings-field">
                  <span className="settings-field-label">模型 ID</span>
                  <input
                    className="settings-input"
                    type="text"
                    list="paopao-model-presets"
                    placeholder="claude-sonnet-4-5 / gpt-5 / qwen3.6-plus"
                    value={editorDraft.model}
                    onChange={(event) => {
                      setModelError(null);
                      setEditorDraft((current) =>
                        current ? { ...current, model: event.target.value } : current
                      );
                    }}
                    disabled={isSavingModels}
                  />
                  <datalist id="paopao-model-presets">
                    {MODEL_PRESETS.map((preset) => (
                      <option key={preset} value={preset} />
                    ))}
                  </datalist>
                </label>

                <label className="settings-field">
                  <span className="settings-field-label">上下文窗口（Tokens）</span>
                  <input
                    className="settings-input"
                    type="number"
                    min={1024}
                    step={1024}
                    value={editorDraft.contextWindowTokens}
                    onChange={(event) => {
                      setModelError(null);
                      setEditorDraft((current) =>
                        current ? { ...current, contextWindowTokens: event.target.value } : current
                      );
                    }}
                    disabled={isSavingModels}
                  />
                </label>

                <label className="settings-field">
                  <span className="settings-field-label">输出令牌上限（Tokens）</span>
                  <input
                    className="settings-input"
                    type="number"
                    min={128}
                    step={128}
                    value={editorDraft.maxOutputTokens}
                    onChange={(event) => {
                      setModelError(null);
                      setEditorDraft((current) =>
                        current ? { ...current, maxOutputTokens: event.target.value } : current
                      );
                    }}
                    disabled={isSavingModels}
                  />
                </label>
              </div>

              <div className="settings-thinking-box">
                <label className="settings-checkbox-row">
                  <input
                    type="checkbox"
                    checked={editorDraft.thinkingEnabled}
                    disabled={isSavingModels}
                    onChange={(event) =>
                      setEditorDraft((current) =>
                        current ? { ...current, thinkingEnabled: event.target.checked } : current
                      )
                    }
                  />
                  <span>此模型支持设置思考强度（Thinking / Reasoning Effort）</span>
                </label>

                {editorDraft.thinkingEnabled ? (
                  <div className="settings-thinking-config">
                    <div className="settings-field">
                      <span className="settings-field-label">支持的强度档位（至少选 1 项）</span>
                      <div className="effort-chip-group">
                        {THINKING_EFFORT_ORDER.map((effort) => {
                          const active = editorDraft.supportedEfforts.includes(effort);
                          return (
                            <button
                              key={effort}
                              type="button"
                              className={`effort-chip ${active ? "selected" : ""}`}
                              disabled={isSavingModels}
                              onClick={() => toggleSupportedEffort(effort)}
                            >
                              {EFFORT_LABELS[effort]}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="settings-form-grid">
                      <label className="settings-field">
                        <span className="settings-field-label">默认思考强度</span>
                        <select
                          className="settings-input settings-select"
                          value={editorDraft.defaultEffort}
                          disabled={isSavingModels}
                          onChange={(event) =>
                            setEditorDraft((current) =>
                              current
                                ? {
                                    ...current,
                                    defaultEffort: event.target.value as ThinkingEffort
                                  }
                                : current
                            )
                          }
                        >
                          {editorDraft.supportedEfforts.map((effort) => (
                            <option key={effort} value={effort}>
                              {EFFORT_LABELS[effort]}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="settings-field">
                        <span className="settings-field-label">思考参数协议</span>
                        <select
                          className="settings-input settings-select"
                          value={editorDraft.thinkingProtocol}
                          disabled={isSavingModels}
                          onChange={(event) =>
                            setEditorDraft((current) =>
                              current
                                ? {
                                    ...current,
                                    thinkingProtocol: event.target.value as ThinkingProtocol
                                  }
                                : current
                            )
                          }
                        >
                          {(Object.keys(THINKING_PROTOCOL_LABELS) as ThinkingProtocol[]).map(
                            (protocol) => (
                              <option key={protocol} value={protocol}>
                                {THINKING_PROTOCOL_LABELS[protocol]}
                              </option>
                            )
                          )}
                        </select>
                      </label>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="settings-model-editor-footer">
                <label className="settings-checkbox-row">
                  <input
                    type="checkbox"
                    checked={editorDraft.setAsDefault}
                    disabled={
                      isSavingModels ||
                      (editorDraft.mode === "edit" && editorDraft.id === settings.defaultModelId)
                    }
                    onChange={(event) =>
                      setEditorDraft((current) =>
                        current ? { ...current, setAsDefault: event.target.checked } : current
                      )
                    }
                  />
                  <span>
                    {editorDraft.mode === "edit" && editorDraft.id === settings.defaultModelId
                      ? "当前已是默认模型（可在其他模型卡片点击「设为默认」切换）"
                      : "保存后设为默认模型"}
                  </span>
                </label>

                <div className="settings-model-editor-buttons">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={isSavingModels}
                    onClick={() => {
                      setEditorDraft(null);
                      setModelError(null);
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="primary-button"
                    disabled={isSavingModels}
                    onClick={() => void handleSaveModelDraft()}
                  >
                    {isSavingModels ? "保存中..." : "保存模型"}
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {modelError ? (
            <div className="settings-error" role="alert" style={{ marginTop: "12px" }}>
              {modelError}
            </div>
          ) : null}
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <div className="section-label">当前</div>
              <h3>访问权限与执行限制</h3>
            </div>
            <span className={`settings-badge ${accessPermission === "full_disk_access" ? "danger" : "active"}`}>
              {accessPermission === "full_disk_access" ? "高风险" : "默认"}
            </span>
          </div>
          <p className="settings-section-copy">
            这是应用级策略，不会随着工作区切换而变化。
          </p>
          <div className="settings-option-list">
            {accessPermissionOptions.map((option) => {
              const checked = accessPermission === option.value;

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
                    disabled={isSavingGlobal}
                    onChange={() => {
                      setGlobalError(null);
                      setAccessPermission(option.value);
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

          <div className="settings-form-grid" style={{ marginTop: "16px" }}>
            <label className="settings-field">
              <span className="settings-field-label">每次问答最大工具调用次数</span>
              <input
                className="settings-input"
                type="number"
                min={1}
                step={1}
                value={maxToolIterations}
                onChange={(event) => {
                  setGlobalError(null);
                  setMaxToolIterations(event.target.value);
                }}
                disabled={isSavingGlobal}
              />
            </label>
          </div>

          <div className="settings-actions">
            <div className="settings-hint">
              {isSavingGlobal
                ? "正在保存全局设置..."
                : hasGlobalChanges
                  ? parsedMaxToolIterations !== null
                    ? "全局设置将在片刻后自动保存。"
                    : "请检查全局设置项。"
                  : "全局设置已保存。"}
            </div>
            {globalError ? (
              <div className="settings-error" role="alert">
                {globalError}
              </div>
            ) : null}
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
        <McpSettingsSection />
      </section>
    </div>
  );
}
