import fs from "node:fs";
import path from "node:path";
import type { AppSettings } from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";

const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
const DEFAULT_MAX_TOOL_ITERATIONS = 1_000;

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function coercePositiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function coerceNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

const DEFAULT_APP_SETTINGS: AppSettings = {
  accessPermission: "workspace_only",
  llmBaseUrl: process.env.PAOPAO_LLM_BASE_URL?.trim() || "",
  llmApiKey: process.env.PAOPAO_LLM_API_KEY?.trim() || "",
  llmModel: process.env.PAOPAO_LLM_MODEL?.trim() || "",
  llmContextWindowTokens: parsePositiveInt(process.env.PAOPAO_LLM_CONTEXT_WINDOW, DEFAULT_CONTEXT_WINDOW_TOKENS),
  llmMaxOutputTokens: parsePositiveInt(process.env.PAOPAO_LLM_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS),
  maxToolIterations: DEFAULT_MAX_TOOL_ITERATIONS,
  isTaskPanelCollapsed: false
};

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
    if (!fs.existsSync(this.options.path)) {
      return DEFAULT_APP_SETTINGS;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.options.path, "utf8")) as Partial<AppSettings>;
      const defaultSettings = DEFAULT_APP_SETTINGS;
      return {
        accessPermission:
          parsed.accessPermission === "full_disk_access" ? "full_disk_access" : "workspace_only",
        llmBaseUrl: coerceNonEmptyString(parsed.llmBaseUrl, defaultSettings.llmBaseUrl),
        llmApiKey: coerceNonEmptyString(parsed.llmApiKey, defaultSettings.llmApiKey),
        llmModel: coerceNonEmptyString(parsed.llmModel, defaultSettings.llmModel),
        llmContextWindowTokens: coercePositiveInt(
          parsed.llmContextWindowTokens,
          defaultSettings.llmContextWindowTokens
        ),
        llmMaxOutputTokens: coercePositiveInt(
          parsed.llmMaxOutputTokens,
          defaultSettings.llmMaxOutputTokens
        ),
        maxToolIterations: coercePositiveInt(
          parsed.maxToolIterations,
          defaultSettings.maxToolIterations
        ),
        isTaskPanelCollapsed:
          typeof parsed.isTaskPanelCollapsed === "boolean"
            ? parsed.isTaskPanelCollapsed
            : defaultSettings.isTaskPanelCollapsed
      };
    } catch {
      return DEFAULT_APP_SETTINGS;
    }
  }

  write(input: Partial<AppSettings>): AppSettings {
    const current = this.read();
    const nextSettings: AppSettings = {
      ...current,
      ...input,
      accessPermission:
        input.accessPermission === "full_disk_access"
          ? "full_disk_access"
          : input.accessPermission === "workspace_only"
            ? "workspace_only"
            : current.accessPermission,
      llmBaseUrl: coerceNonEmptyString(input.llmBaseUrl, current.llmBaseUrl),
      llmApiKey: coerceNonEmptyString(input.llmApiKey, current.llmApiKey),
      llmModel: coerceNonEmptyString(input.llmModel, current.llmModel),
      llmContextWindowTokens: coercePositiveInt(input.llmContextWindowTokens, current.llmContextWindowTokens),
      llmMaxOutputTokens: coercePositiveInt(input.llmMaxOutputTokens, current.llmMaxOutputTokens),
      maxToolIterations: coercePositiveInt(input.maxToolIterations, current.maxToolIterations),
      isTaskPanelCollapsed:
        typeof input.isTaskPanelCollapsed === "boolean"
          ? input.isTaskPanelCollapsed
          : current.isTaskPanelCollapsed
    };

    this.ensureParentDir();
    writeJsonAtomic(this.options.path, nextSettings);
    this.cached = nextSettings;
    return nextSettings;
  }
}
