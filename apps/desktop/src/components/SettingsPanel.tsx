import { useEffect, useRef, useState } from "react";
import type { AppAccessPermission, AppSettings } from "@paopao/shared";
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
    title: "Workspace only",
    description: "Read/Edit/Write/Grep/Glob and controlled Bash stay inside the active workspace.",
    risk: "Recommended default. Out-of-scope access is blocked by runtime."
  },
  {
    value: "full_disk_access",
    title: "Full disk access",
    description: "Agent can access and modify arbitrary files on the machine, not just the active workspace.",
    risk: "High risk. Enable only when cross-repo or system-level file access is required."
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
    llmMaxOutputTokens: String(settings.llmMaxOutputTokens)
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
  const isModelValid = resolvedModel.length > 0;
  const hasUnsavedChanges =
    draft.accessPermission !== settings.accessPermission ||
    trimmedBaseUrl !== settings.llmBaseUrl.trim() ||
    trimmedApiKey !== settings.llmApiKey.trim() ||
    resolvedModel !== settings.llmModel ||
    draft.llmContextWindowTokens !== String(settings.llmContextWindowTokens) ||
    draft.llmMaxOutputTokens !== String(settings.llmMaxOutputTokens);
  const canSaveDraft =
    hasUnsavedChanges &&
    trimmedBaseUrl.length > 0 &&
    trimmedApiKey.length > 0 &&
    isModelValid &&
    parsedContextWindowTokens !== null &&
    parsedMaxOutputTokens !== null;
  const saveSignature = [
    draft.accessPermission,
    trimmedBaseUrl,
    trimmedApiKey,
    draft.modelChoice,
    draft.customModel.trim(),
    draft.llmContextWindowTokens,
    draft.llmMaxOutputTokens,
    settings.accessPermission,
    settings.llmBaseUrl.trim(),
    settings.llmApiKey.trim(),
    settings.llmModel,
    String(settings.llmContextWindowTokens),
    String(settings.llmMaxOutputTokens),
    settings.websearchKey,
    String(settings.isTaskPanelCollapsed)
  ].join("\u0000");

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, []);

  function buildSavePayload(): Partial<AppSettings> | null {
    if (!canSaveDraft || parsedContextWindowTokens === null || parsedMaxOutputTokens === null) {
      return null;
    }

    return {
      accessPermission: draft.accessPermission,
      llmBaseUrl: trimmedBaseUrl,
      llmApiKey: trimmedApiKey,
      llmModel: resolvedModel,
      llmContextWindowTokens: parsedContextWindowTokens,
      llmMaxOutputTokens: parsedMaxOutputTokens,
      websearchKey: settings.websearchKey,
      isTaskPanelCollapsed: settings.isTaskPanelCollapsed
    };
  }

  saveActionRef.current = async () => {
    const nextSave = saveChainRef.current.then(async () => {
      const payload = buildSavePayload();
      if (!payload) {
        setSaveError("请先完成 LLM config");
        return false;
      }

      setIsSaving(true);
      setSaveError(null);

      try {
        await actions.updateAppSettings(payload);
        return true;
      } catch {
        setSaveError("设置保存失败了");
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
      setSaveError("请先完成 LLM config");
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
            <div className="eyebrow">Application settings</div>
            <h2 id="settings-title">Settings</h2>
            <p className="settings-panel-copy">
              Update global application settings here. LLM connection details are written to
              <code>C:\\Users\\whp\\.paopao\\app-settings.json</code>.
            </p>
          </div>
          <button className="icon-button" type="button" aria-label="Close settings" onClick={() => void closeActionRef.current()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <div className="section-label">Active</div>
              <h3>Access permission</h3>
            </div>
            <span className={`settings-badge ${draft.accessPermission === "full_disk_access" ? "danger" : "active"}`}>
              {draft.accessPermission === "full_disk_access" ? "High risk" : "Default"}
            </span>
          </div>
          <p className="settings-section-copy">
            This is an application-level policy. It does not follow workspace switches.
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
                        {option.value === "full_disk_access" ? "Danger" : "Recommended"}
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
              <h3>Model connection</h3>
            </div>
            <span className="settings-badge active">Editable</span>
          </div>
          <p className="settings-section-copy">
            This config controls which model service the runtime uses, plus the context window and
            output token budgets.
          </p>

          <div className="settings-form-grid">
            <label className="settings-field">
              <span className="settings-field-label">Base URL</span>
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
              <span className="settings-field-label">API Key</span>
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
              <span className="settings-field-label">Model</span>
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
                <option value="custom">Custom model...</option>
              </select>
            </label>

            {draft.modelChoice === "custom" ? (
              <label className="settings-field">
                <span className="settings-field-label">Custom model name</span>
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
              <span className="settings-field-label">Context window</span>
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
              <span className="settings-field-label">Output token limit</span>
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
          </div>

          <div className="settings-actions">
            <div className="settings-hint">
              {isSaving
                ? "Saving settings..."
                : hasUnsavedChanges
                  ? canSaveDraft
                    ? "Changes will save automatically in 1 second."
                    : "Complete the LLM config to save."
                  : "All settings are saved."}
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
