import test from "node:test";
import assert from "node:assert/strict";
import {
  createDefaultModelThinkingConfig,
  isAppSettingsConfigured,
  resolveDefaultModel,
  resolveEffectiveModelForSession,
  resolveInitialModelForNewSession,
  resolveThinkingBudgetTokens,
  resolveThinkingEffortForModel,
  type AppSettings,
  type LlmModelConfig
} from "./index.ts";

function makeModel(overrides: Partial<LlmModelConfig> & { id: string }): LlmModelConfig {
  return {
    name: "",
    apiProtocol: "auto",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "test-model",
    contextWindowTokens: 128_000,
    maxOutputTokens: 8_192,
    thinking: createDefaultModelThinkingConfig(),
    ...overrides
  };
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    accessPermission: "workspace_only",
    models: [],
    defaultModelId: null,
    lastUsedModelId: null,
    lastUsedThinkingEffort: null,
    llmBaseUrl: "",
    llmApiKey: "",
    llmModel: "",
    llmContextWindowTokens: 128_000,
    llmMaxOutputTokens: 8_192,
    maxToolIterations: 1_000,
    isTaskPanelCollapsed: false,
    ...overrides
  };
}

test("isAppSettingsConfigured checks valid multi-model entries", () => {
  assert.equal(isAppSettingsConfigured(makeSettings()), false);
  assert.equal(
    isAppSettingsConfigured(
      makeSettings({
        models: [makeModel({ id: "m1" })],
        defaultModelId: "m1"
      })
    ),
    true
  );
});

test("resolveInitialModelForNewSession prefers lastUsedModelId and falls back to defaultModelId", () => {
  const m1 = makeModel({
    id: "m1",
    model: "gpt-5",
    thinking: {
      enabled: true,
      protocol: "openai_reasoning_effort",
      supportedEfforts: ["low", "medium", "high"],
      defaultEffort: "medium"
    }
  });
  const m2 = makeModel({
    id: "m2",
    model: "claude-sonnet-4-5",
    thinking: {
      enabled: true,
      protocol: "anthropic_budget",
      supportedEfforts: ["off", "low", "high"],
      defaultEffort: "low"
    }
  });

  const withLastUsed = resolveInitialModelForNewSession(
    makeSettings({
      models: [m1, m2],
      defaultModelId: "m1",
      lastUsedModelId: "m2",
      lastUsedThinkingEffort: "high"
    })
  );
  assert.equal(withLastUsed?.model.id, "m2");
  assert.equal(withLastUsed?.thinkingEffort, "high");
  assert.equal(withLastUsed?.source, "last_used");

  // Unrecognized effort falls back to model defaultEffort
  const invalidEffort = resolveInitialModelForNewSession(
    makeSettings({
      models: [m1, m2],
      defaultModelId: "m1",
      lastUsedModelId: "m2",
      lastUsedThinkingEffort: "max"
    })
  );
  assert.equal(invalidEffort?.model.id, "m2");
  assert.equal(invalidEffort?.thinkingEffort, "low");

  // Missing lastUsedModelId falls back to defaultModelId
  const missingLastUsed = resolveInitialModelForNewSession(
    makeSettings({
      models: [m1, m2],
      defaultModelId: "m1",
      lastUsedModelId: "deleted_id",
      lastUsedThinkingEffort: "high"
    })
  );
  assert.equal(missingLastUsed?.model.id, "m1");
  assert.equal(missingLastUsed?.thinkingEffort, "medium");
  assert.equal(missingLastUsed?.source, "default");
});

test("resolveEffectiveModelForSession preserves session binding or marks fallback when removed", () => {
  const m1 = makeModel({ id: "m1", model: "default-model" });
  const m2 = makeModel({
    id: "m2",
    model: "reasoning-model",
    thinking: {
      enabled: true,
      protocol: "auto",
      supportedEfforts: ["low", "high"],
      defaultEffort: "low"
    }
  });
  const settings = makeSettings({ models: [m1, m2], defaultModelId: "m1" });

  const bound = resolveEffectiveModelForSession(settings, {
    modelId: "m2",
    thinkingEffort: "high"
  });
  assert.equal(bound?.model.id, "m2");
  assert.equal(bound?.thinkingEffort, "high");
  assert.equal(bound?.isFallback, false);

  const legacySession = resolveEffectiveModelForSession(settings, {
    modelId: null,
    thinkingEffort: null
  });
  assert.equal(legacySession?.model.id, "m1");
  assert.equal(legacySession?.thinkingEffort, null);
  assert.equal(legacySession?.isFallback, false);

  const removedModelSession = resolveEffectiveModelForSession(settings, {
    modelId: "m_removed",
    thinkingEffort: "high"
  });
  assert.equal(removedModelSession?.model.id, "m1");
  assert.equal(removedModelSession?.isFallback, true);
});

test("resolveThinkingEffortForModel and resolveThinkingBudgetTokens resolve defaults", () => {
  const plain = makeModel({ id: "plain" });
  assert.equal(resolveThinkingEffortForModel(plain, "high"), null);

  const thinkingModel = makeModel({
    id: "think",
    thinking: {
      enabled: true,
      protocol: "anthropic_budget",
      supportedEfforts: ["off", "low", "high"],
      defaultEffort: "low",
      budgetTokens: { high: 16_000 }
    }
  });
  assert.equal(resolveThinkingEffortForModel(thinkingModel, "medium"), "low");
  assert.equal(resolveThinkingBudgetTokens(thinkingModel.thinking, "off"), null);
  assert.equal(resolveThinkingBudgetTokens(thinkingModel.thinking, "low"), 4_096);
  assert.equal(resolveThinkingBudgetTokens(thinkingModel.thinking, "high"), 16_000);
  assert.equal(resolveDefaultModel(makeSettings({ models: [plain, thinkingModel], defaultModelId: "think" }))?.id, "think");
});
