import { useState, type FormEvent } from "react";
import {
  createDefaultModelThinkingConfig,
  type LlmApiProtocol,
  type LlmModelConfig
} from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";

type OnboardingPanelProps = {
  onOpenSettings: () => void;
};

type OnboardingDraft = {
  apiProtocol: LlmApiProtocol;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
};

function createModelId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `mdl_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  return `mdl_${Date.now().toString(36)}`;
}

function buildDraftFromSettings(settings: {
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
}): OnboardingDraft {
  return {
    apiProtocol: "auto",
    llmBaseUrl: settings.llmBaseUrl,
    llmApiKey: settings.llmApiKey,
    llmModel: settings.llmModel
  };
}

export function OnboardingPanel({ onOpenSettings }: OnboardingPanelProps) {
  const settings = usePaopaoSelector((state) => state.appSettings);
  const actions = usePaopaoActions();
  const [draft, setDraft] = useState<OnboardingDraft>(() => buildDraftFromSettings(settings));
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const trimmedBaseUrl = draft.llmBaseUrl.trim();
  const trimmedApiKey = draft.llmApiKey.trim();
  const trimmedModel = draft.llmModel.trim();
  const canSave = trimmedBaseUrl.length > 0 && trimmedApiKey.length > 0 && trimmedModel.length > 0;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();

    if (!canSave) {
      setSaveError("请先填写 LLM 连接信息。");
      return;
    }

    setIsSaving(true);
    setSaveError(null);

    try {
      const firstModel: LlmModelConfig = {
        id: createModelId(),
        name: "",
        apiProtocol: draft.apiProtocol,
        baseUrl: trimmedBaseUrl,
        apiKey: trimmedApiKey,
        model: trimmedModel,
        contextWindowTokens: settings.llmContextWindowTokens,
        maxOutputTokens: settings.llmMaxOutputTokens,
        thinking: createDefaultModelThinkingConfig()
      };
      await actions.updateAppSettings({
        accessPermission: settings.accessPermission,
        models: [firstModel],
        defaultModelId: firstModel.id,
        maxToolIterations: settings.maxToolIterations,
        isTaskPanelCollapsed: settings.isTaskPanelCollapsed
      });
    } catch {
      setSaveError("保存失败了，请检查连接信息后重试。");
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <main className="onboarding-shell">
      <div className="onboarding-panel">
        <div className="onboarding-copy">
          <div className="eyebrow">First run</div>
          <h1>先完成连接配置，再进入工作台</h1>
          <p>
            泡泡Bot 需要一个可用的 LLM 端点、API Key 和模型名。配置完成后，你可以在设置中随时添加更多模型或配置思考强度。
          </p>

          <div className="onboarding-steps">
            <div className="onboarding-step">
              <span className="onboarding-step-index">1</span>
              <div>
                <strong>填入服务地址</strong>
                <p>支持 OpenAI-compatible 或 Anthropic 风格的 endpoint。</p>
              </div>
            </div>
            <div className="onboarding-step">
              <span className="onboarding-step-index">2</span>
              <div>
                <strong>输入 API Key 与模型</strong>
                <p>模型名可以直接填你服务端要求的名称。</p>
              </div>
            </div>
            <div className="onboarding-step">
              <span className="onboarding-step-index">3</span>
              <div>
                <strong>保存后继续</strong>
                <p>保存成功后会设为默认模型并自动进入主界面。</p>
              </div>
            </div>
          </div>

          <div className="onboarding-note">
            默认权限会保持在 <strong>workspace only</strong>，更安全。高级访问权限、多模型管理和思考强度可以在完整设置里调整。
          </div>
        </div>

        <section className="onboarding-card">
          <form className="onboarding-form" onSubmit={(event) => void handleSubmit(event)}>
            <div className="settings-field">
              <span className="settings-field-label">API 协议</span>
              <select
                className="settings-input settings-select"
                value={draft.apiProtocol}
                onChange={(event) =>
                  setDraft((current) => ({
                    ...current,
                    apiProtocol: event.target.value as LlmApiProtocol
                  }))
                }
              >
                <option value="auto">自动识别 (Auto)</option>
                <option value="openai_compatible">OpenAI 兼容 (/chat/completions)</option>
                <option value="anthropic">Anthropic Messages (/v1/messages)</option>
              </select>
            </div>

            <div className="settings-field">
              <span className="settings-field-label">LLM Base URL</span>
              <input
                className="settings-input"
                value={draft.llmBaseUrl}
                onChange={(event) => setDraft((current) => ({ ...current, llmBaseUrl: event.target.value }))}
                placeholder="https://api.openai.com/v1"
                autoComplete="off"
              />
            </div>

            <div className="settings-field">
              <span className="settings-field-label">API Key</span>
              <input
                className="settings-input"
                value={draft.llmApiKey}
                onChange={(event) => setDraft((current) => ({ ...current, llmApiKey: event.target.value }))}
                placeholder="sk-..."
                autoComplete="off"
                type="password"
              />
            </div>

            <div className="settings-field">
              <span className="settings-field-label">Model</span>
              <input
                className="settings-input"
                value={draft.llmModel}
                onChange={(event) => setDraft((current) => ({ ...current, llmModel: event.target.value }))}
                placeholder="gpt-5 / claude-sonnet-4-5 / qwen3.6-plus"
                autoComplete="off"
              />
            </div>

            <div className="onboarding-help">
              只要这三项可用，就可以开始对话、执行任务和使用工具。
            </div>

            {saveError ? (
              <div className="settings-error" role="alert">
                {saveError}
              </div>
            ) : null}

            <div className="onboarding-actions">
              <button className="primary-button" type="submit" disabled={!canSave || isSaving}>
                {isSaving ? "Saving..." : "Save and continue"}
              </button>
              <button className="secondary-button" type="button" onClick={onOpenSettings}>
                Open full settings
              </button>
            </div>
          </form>
        </section>
      </div>
    </main>
  );
}
