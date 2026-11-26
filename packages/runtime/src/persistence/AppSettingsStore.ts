import fs from "node:fs";
import path from "node:path";
import {
  createDefaultModelThinkingConfig,
  isModelConfigValid,
  resolveDefaultModel,
  resolveThinkingEffortForModel,
  THINKING_EFFORT_ORDER,
  type AppSettings,
  type LlmApiProtocol,
  type LlmModelConfig,
  type ModelThinkingConfig,
  type ThinkingEffort,
  type ThinkingProtocol
} from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";

const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
const DEFAULT_MAX_TOOL_ITERATIONS = 1_000;
export const MIGRATED_DEFAULT_MODEL_ID = "mdl_default_migrated";

const VALID_API_PROTOCOLS: readonly LlmApiProtocol[] = ["auto", "openai_compatible", "anthropic"];
const VALID_THINKING_PROTOCOLS: readonly ThinkingProtocol[] = [
  "auto",
  "openai_reasoning_effort",
  "anthropic_budget",
  "anthropic_adaptive",
  "qwen_thinking",
  "glm_thinking"
];

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function coercePositiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function coerceString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function coerceNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function coerceApiProtocol(value: unknown): LlmApiProtocol {
  return typeof value === "string" && VALID_API_PROTOCOLS.includes(value as LlmApiProtocol)
    ? (value as LlmApiProtocol)
    : "auto";
}

function coerceThinkingProtocol(value: unknown): ThinkingProtocol {
  return typeof value === "string" && VALID_THINKING_PROTOCOLS.includes(value as ThinkingProtocol)
    ? (value as ThinkingProtocol)
    : "auto";
}

function coerceThinkingEffort(value: unknown): ThinkingEffort | null {
  return typeof value === "string" && THINKING_EFFORT_ORDER.includes(value as ThinkingEffort)
    ? (value as ThinkingEffort)
    : null;
}

function normalizeThinkingConfig(raw: unknown): ModelThinkingConfig {
  const defaults = createDefaultModelThinkingConfig();
  if (!raw || typeof raw !== "object") {
    return defaults;
  }

  const candidate = raw as Partial<ModelThinkingConfig>;
  const rawEfforts = Array.isArray(candidate.supportedEfforts)
    ? candidate.supportedEfforts
        .map((effort) => coerceThinkingEffort(effort))
        .filter((effort): effort is ThinkingEffort => effort !== null)
    : [];
  const supportedEfforts = Array.from(new Set(rawEfforts));
  const finalEfforts: ThinkingEffort[] =
    supportedEfforts.length > 0 ? supportedEfforts : [...defaults.supportedEfforts];
  const requestedDefault = coerceThinkingEffort(candidate.defaultEffort);
  const defaultEffort =
    requestedDefault && finalEfforts.includes(requestedDefault) ? requestedDefault : finalEfforts[0];

  let budgetTokens: ModelThinkingConfig["budgetTokens"];
  if (candidate.budgetTokens && typeof candidate.budgetTokens === "object") {
    const cleaned: Partial<Record<Exclude<ThinkingEffort, "off">, number>> = {};
    for (const effort of ["minimal", "low", "medium", "high", "max"] as const) {
      const value = (candidate.budgetTokens as Record<string, unknown>)[effort];
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        cleaned[effort] = Math.floor(value);
      }
    }
    if (Object.keys(cleaned).length > 0) {
      budgetTokens = cleaned;
    }
  }

  return {
    enabled: typeof candidate.enabled === "boolean" ? candidate.enabled : defaults.enabled,
    protocol: coerceThinkingProtocol(candidate.protocol),
    supportedEfforts: finalEfforts,
    defaultEffort,
    ...(budgetTokens ? { budgetTokens } : {})
  };
}

function normalizeModelList(rawModels: unknown): LlmModelConfig[] {
  if (!Array.isArray(rawModels)) {
    return [];
  }

  const seenIds = new Set<string>();
  const normalized: LlmModelConfig[] = [];

  for (let index = 0; index < rawModels.length; index += 1) {
    const raw = rawModels[index];
    if (!raw || typeof raw !== "object") {
      continue;
    }

    const candidate = raw as Partial<LlmModelConfig>;
    let id = coerceString(candidate.id) || `mdl_${index + 1}`;
    while (seenIds.has(id)) {
      id = `${id}_${index + 1}`;
    }
    seenIds.add(id);

    normalized.push({
      id,
      name: coerceString(candidate.name),
      apiProtocol: coerceApiProtocol(candidate.apiProtocol),
      baseUrl: coerceString(candidate.baseUrl),
      apiKey: coerceString(candidate.apiKey),
      model: coerceString(candidate.model),
      contextWindowTokens: coercePositiveInt(candidate.contextWindowTokens, DEFAULT_CONTEXT_WINDOW_TOKENS),
      maxOutputTokens: coercePositiveInt(candidate.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS),
      thinking: normalizeThinkingConfig(candidate.thinking)
    });
  }

  return normalized;
}

function syncSettingsWithModels(base: Omit<AppSettings, "llmBaseUrl" | "llmApiKey" | "llmModel" | "llmContextWindowTokens" | "llmMaxOutputTokens"> & {
  llmContextWindowTokens: number;
  llmMaxOutputTokens: number;
}): AppSettings {
  const models = base.models;
  const validModels = models.filter((model) => isModelConfigValid(model));
  const preferredDefault =
    (base.defaultModelId ? validModels.find((model) => model.id === base.defaultModelId) : undefined) ??
    validModels[0] ??
    (base.defaultModelId ? models.find((model) => model.id === base.defaultModelId) : undefined) ??
    models[0] ??
    null;
  const defaultModelId = preferredDefault?.id ?? null;

  const lastUsedModel =
    base.lastUsedModelId
      ? models.find((model) => model.id === base.lastUsedModelId && isModelConfigValid(model)) ?? null
      : null;
  const lastUsedModelId = lastUsedModel?.id ?? null;
  const lastUsedThinkingEffort = lastUsedModel
    ? resolveThinkingEffortForModel(lastUsedModel, base.lastUsedThinkingEffort)
    : null;

  const mirrorModel = resolveDefaultModel({ models, defaultModelId }) ?? preferredDefault;

  return {
    accessPermission: base.accessPermission,
    models,
    defaultModelId,
    lastUsedModelId,
    lastUsedThinkingEffort,
    llmBaseUrl: mirrorModel?.baseUrl ?? "",
    llmApiKey: mirrorModel?.apiKey ?? "",
    llmModel: mirrorModel?.model ?? "",
    llmContextWindowTokens: mirrorModel?.contextWindowTokens ?? base.llmContextWindowTokens,
    llmMaxOutputTokens: mirrorModel?.maxOutputTokens ?? base.llmMaxOutputTokens,
    maxToolIterations: base.maxToolIterations,
    isTaskPanelCollapsed: base.isTaskPanelCollapsed
  };
}

function buildDefaultAppSettings(): AppSettings {
  const envBaseUrl = process.env.PAOPAO_LLM_BASE_URL?.trim() || "";
  const envApiKey = process.env.PAOPAO_LLM_API_KEY?.trim() || "";
  const envModel = process.env.PAOPAO_LLM_MODEL?.trim() || "";
  const envContextWindow = parsePositiveInt(
    process.env.PAOPAO_LLM_CONTEXT_WINDOW,
    DEFAULT_CONTEXT_WINDOW_TOKENS
  );
  const envMaxOutput = parsePositiveInt(
    process.env.PAOPAO_LLM_MAX_OUTPUT_TOKENS,
    DEFAULT_MAX_OUTPUT_TOKENS
  );

  const models: LlmModelConfig[] =
    envBaseUrl && envApiKey && envModel
      ? [
          {
            id: MIGRATED_DEFAULT_MODEL_ID,
            name: "",
            apiProtocol: "auto",
            baseUrl: envBaseUrl,
            apiKey: envApiKey,
            model: envModel,
            contextWindowTokens: envContextWindow,
            maxOutputTokens: envMaxOutput,
            thinking: createDefaultModelThinkingConfig()
          }
        ]
      : [];

  return syncSettingsWithModels({
    accessPermission: "workspace_only",
    models,
    defaultModelId: models[0]?.id ?? null,
    lastUsedModelId: null,
    lastUsedThinkingEffort: null,
    llmContextWindowTokens: envContextWindow,
    llmMaxOutputTokens: envMaxOutput,
    maxToolIterations: DEFAULT_MAX_TOOL_ITERATIONS,
    isTaskPanelCollapsed: false
  });
}

type AppSettingsStoreOptions = {
  path: string;
};

export class AppSettingsStore {
  // App settings are read many times per agent turn (loop bound, gateway
  // context budget, tool execution, ...). The file is small but each read did
  // existsSync + readFileSync + JSON.parse. Cache the parsed result; write()
  // is the only in-process mutation path and refreshes the cache.
  private cached: AppSettings | null = null;

  constructor(private readonly options: AppSettingsStoreOptions) {}

  private ensureParentDir(): void {
    fs.mkdirSync(path.dirname(this.options.path), { recursive: true });
  }

  read(): AppSettings {
    if (this.cached) {
      return this.cached;
    }

    this.cached = this.readFromDisk();
    return this.cached;
  }

  private readFromDisk(): AppSettings {
    const defaultSettings = buildDefaultAppSettings();
    if (!fs.existsSync(this.options.path)) {
      return defaultSettings;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.options.path, "utf8")) as Partial<AppSettings>;
      const contextWindowTokens = coercePositiveInt(
        parsed.llmContextWindowTokens,
        defaultSettings.llmContextWindowTokens
      );
      const maxOutputTokens = coercePositiveInt(
        parsed.llmMaxOutputTokens,
        defaultSettings.llmMaxOutputTokens
      );

      let models: LlmModelConfig[];
      let defaultModelId: string | null;

      if (Array.isArray(parsed.models)) {
        models = normalizeModelList(parsed.models);
        defaultModelId = typeof parsed.defaultModelId === "string" ? parsed.defaultModelId : null;
      } else {
        const legacyBaseUrl = coerceNonEmptyString(parsed.llmBaseUrl, defaultSettings.llmBaseUrl);
        const legacyApiKey = coerceNonEmptyString(parsed.llmApiKey, defaultSettings.llmApiKey);
        const legacyModel = coerceNonEmptyString(parsed.llmModel, defaultSettings.llmModel);
        if (legacyBaseUrl && legacyApiKey && legacyModel) {
          models = [
            {
              id: MIGRATED_DEFAULT_MODEL_ID,
              name: "",
              apiProtocol: "auto",
              baseUrl: legacyBaseUrl,
              apiKey: legacyApiKey,
              model: legacyModel,
              contextWindowTokens,
              maxOutputTokens,
              thinking: createDefaultModelThinkingConfig()
            }
          ];
          defaultModelId = MIGRATED_DEFAULT_MODEL_ID;
        } else {
          models = [];
          defaultModelId = null;
        }
      }

      return syncSettingsWithModels({
        accessPermission:
          parsed.accessPermission === "full_disk_access" ? "full_disk_access" : "workspace_only",
        models,
        defaultModelId,
        lastUsedModelId: typeof parsed.lastUsedModelId === "string" ? parsed.lastUsedModelId : null,
        lastUsedThinkingEffort: coerceThinkingEffort(parsed.lastUsedThinkingEffort),
        llmContextWindowTokens: contextWindowTokens,
        llmMaxOutputTokens: maxOutputTokens,
        maxToolIterations: coercePositiveInt(
          parsed.maxToolIterations,
          defaultSettings.maxToolIterations
        ),
        isTaskPanelCollapsed:
          typeof parsed.isTaskPanelCollapsed === "boolean"
            ? parsed.isTaskPanelCollapsed
            : defaultSettings.isTaskPanelCollapsed
      });
    } catch {
      return defaultSettings;
    }
  }

  write(input: Partial<AppSettings>): AppSettings {
    const current = this.read();
    const hasExplicitModels = Array.isArray(input.models);
    const hasLegacyLlmUpdate =
      input.llmBaseUrl !== undefined ||
      input.llmApiKey !== undefined ||
      input.llmModel !== undefined ||
      input.llmContextWindowTokens !== undefined ||
      input.llmMaxOutputTokens !== undefined;

    let nextModels = hasExplicitModels ? normalizeModelList(input.models) : [...current.models];
    let nextDefaultModelId =
      input.defaultModelId !== undefined ? input.defaultModelId : current.defaultModelId;

    if (!hasExplicitModels && hasLegacyLlmUpdate) {
      const nextBaseUrl = coerceNonEmptyString(input.llmBaseUrl, current.llmBaseUrl);
      const nextApiKey = coerceNonEmptyString(input.llmApiKey, current.llmApiKey);
      const nextModelName = coerceNonEmptyString(input.llmModel, current.llmModel);
      const nextContextWindow = coercePositiveInt(
        input.llmContextWindowTokens,
        current.llmContextWindowTokens
      );
      const nextMaxOutput = coercePositiveInt(
        input.llmMaxOutputTokens,
        current.llmMaxOutputTokens
      );

      const targetDefault =
        (nextDefaultModelId ? nextModels.find((model) => model.id === nextDefaultModelId) : null) ??
        nextModels[0] ??
        null;

      if (targetDefault) {
        nextModels = nextModels.map((model) =>
          model.id === targetDefault.id
            ? {
                ...model,
                baseUrl: nextBaseUrl,
                apiKey: nextApiKey,
                model: nextModelName,
                contextWindowTokens: nextContextWindow,
                maxOutputTokens: nextMaxOutput
              }
            : model
        );
      } else if (nextBaseUrl && nextApiKey && nextModelName) {
        const created: LlmModelConfig = {
          id: MIGRATED_DEFAULT_MODEL_ID,
          name: "",
          apiProtocol: "auto",
          baseUrl: nextBaseUrl,
          apiKey: nextApiKey,
          model: nextModelName,
          contextWindowTokens: nextContextWindow,
          maxOutputTokens: nextMaxOutput,
          thinking: createDefaultModelThinkingConfig()
        };
        nextModels = [created];
        nextDefaultModelId = created.id;
      }
    }

    const nextSettings = syncSettingsWithModels({
      accessPermission:
        input.accessPermission === "full_disk_access"
          ? "full_disk_access"
          : input.accessPermission === "workspace_only"
            ? "workspace_only"
            : current.accessPermission,
      models: nextModels,
      defaultModelId: nextDefaultModelId,
      lastUsedModelId:
        input.lastUsedModelId !== undefined ? input.lastUsedModelId : current.lastUsedModelId,
      lastUsedThinkingEffort:
        input.lastUsedThinkingEffort !== undefined
          ? coerceThinkingEffort(input.lastUsedThinkingEffort)
          : current.lastUsedThinkingEffort,
      llmContextWindowTokens: coercePositiveInt(
        input.llmContextWindowTokens,
        current.llmContextWindowTokens
      ),
      llmMaxOutputTokens: coercePositiveInt(input.llmMaxOutputTokens, current.llmMaxOutputTokens),
      maxToolIterations: coercePositiveInt(input.maxToolIterations, current.maxToolIterations),
      isTaskPanelCollapsed:
        typeof input.isTaskPanelCollapsed === "boolean"
          ? input.isTaskPanelCollapsed
          : current.isTaskPanelCollapsed
    });

    this.ensureParentDir();
    writeJsonAtomic(this.options.path, nextSettings);
    this.cached = nextSettings;
    return nextSettings;
  }
}
