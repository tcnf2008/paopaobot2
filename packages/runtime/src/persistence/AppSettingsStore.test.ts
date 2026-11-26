import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppSettingsStore, MIGRATED_DEFAULT_MODEL_ID } from "./AppSettingsStore.ts";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("AppSettingsStore returns workspace_only and empty models by default", () => {
  const tempDir = createTempDir("paopao-app-settings-");
  const store = new AppSettingsStore({
    path: path.join(tempDir, "app-settings.json")
  });

  assert.deepEqual(store.read(), {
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
    isTaskPanelCollapsed: false
  });
});

test("AppSettingsStore persists legacy fields into migrated default model", () => {
  const tempDir = createTempDir("paopao-app-settings-");
  const store = new AppSettingsStore({
    path: path.join(tempDir, "app-settings.json")
  });

  const saved = store.write({
    accessPermission: "full_disk_access",
    llmBaseUrl: "https://example.com/v1",
    llmApiKey: "api-key",
    llmModel: "astron-code-latest",
    llmContextWindowTokens: 256_000,
    llmMaxOutputTokens: 16_384,
    maxToolIterations: 2_000,
    isTaskPanelCollapsed: true
  });

  assert.equal(saved.accessPermission, "full_disk_access");
  assert.equal(saved.defaultModelId, MIGRATED_DEFAULT_MODEL_ID);
  assert.equal(saved.models.length, 1);
  assert.equal(saved.models[0]?.model, "astron-code-latest");
  assert.equal(saved.llmBaseUrl, "https://example.com/v1");
  assert.equal(saved.llmApiKey, "api-key");
  assert.equal(saved.llmModel, "astron-code-latest");
  assert.equal(saved.llmContextWindowTokens, 256_000);
  assert.equal(saved.llmMaxOutputTokens, 16_384);
  assert.equal(saved.maxToolIterations, 2_000);
  assert.equal(saved.isTaskPanelCollapsed, true);
  assert.deepEqual(store.read(), saved);
});

test("AppSettingsStore migrates legacy single-model JSON on disk", () => {
  const tempDir = createTempDir("paopao-app-settings-");
  const targetPath = path.join(tempDir, "app-settings.json");
  fs.writeFileSync(
    targetPath,
    JSON.stringify({
      accessPermission: "workspace_only",
      llmBaseUrl: "https://legacy.example.com/v1",
      llmApiKey: "legacy-key",
      llmModel: "legacy-model",
      llmContextWindowTokens: 64_000,
      llmMaxOutputTokens: 4_096,
      maxToolIterations: 500,
      isTaskPanelCollapsed: false
    })
  );

  const store = new AppSettingsStore({ path: targetPath });
  const loaded = store.read();
  assert.equal(loaded.models.length, 1);
  assert.equal(loaded.defaultModelId, MIGRATED_DEFAULT_MODEL_ID);
  assert.equal(loaded.models[0]?.baseUrl, "https://legacy.example.com/v1");
  assert.equal(loaded.models[0]?.apiKey, "legacy-key");
  assert.equal(loaded.models[0]?.model, "legacy-model");
  assert.equal(loaded.models[0]?.contextWindowTokens, 64_000);
  assert.equal(loaded.models[0]?.maxOutputTokens, 4_096);
});

test("AppSettingsStore manages multi-model default fallback and cleans stale lastUsedModelId", () => {
  const tempDir = createTempDir("paopao-app-settings-");
  const store = new AppSettingsStore({
    path: path.join(tempDir, "app-settings.json")
  });

  const saved = store.write({
    models: [
      {
        id: "m1",
        name: "Model One",
        apiProtocol: "openai_compatible",
        baseUrl: "https://one.example.com/v1",
        apiKey: "k1",
        model: "gpt-5",
        contextWindowTokens: 128_000,
        maxOutputTokens: 8_192,
        thinking: {
          enabled: true,
          protocol: "openai_reasoning_effort",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium"
        }
      },
      {
        id: "m2",
        name: "Model Two",
        apiProtocol: "anthropic",
        baseUrl: "https://two.example.com",
        apiKey: "k2",
        model: "claude-sonnet-4-5",
        contextWindowTokens: 200_000,
        maxOutputTokens: 16_384,
        thinking: {
          enabled: false,
          protocol: "auto",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium"
        }
      }
    ],
    defaultModelId: "m2",
    lastUsedModelId: "m1",
    lastUsedThinkingEffort: "high"
  });

  assert.equal(saved.defaultModelId, "m2");
  assert.equal(saved.llmModel, "claude-sonnet-4-5");
  assert.equal(saved.lastUsedModelId, "m1");
  assert.equal(saved.lastUsedThinkingEffort, "high");

  // Delete m1 and m2 default -> defaultModelId falls back to remaining model, lastUsedModelId resets to null
  const afterDelete = store.write({
    models: [saved.models[0]!]
  });
  assert.equal(afterDelete.defaultModelId, "m1");
  assert.equal(afterDelete.llmModel, "gpt-5");
});

test("AppSettingsStore preserves access permission on partial writes", () => {
  const tempDir = createTempDir("paopao-app-settings-");
  const store = new AppSettingsStore({
    path: path.join(tempDir, "app-settings.json")
  });

  store.write({
    accessPermission: "full_disk_access",
    llmBaseUrl: "https://example.com/v1",
    llmApiKey: "api-key",
    llmModel: "astron-code-latest",
    llmContextWindowTokens: 256_000,
    llmMaxOutputTokens: 16_384,
    maxToolIterations: 2_000,
    isTaskPanelCollapsed: true
  });

  const saved = store.write({
    llmBaseUrl: "https://example.com/v1",
    llmApiKey: "new-api-key",
    llmModel: "gpt-5",
    llmContextWindowTokens: 128_000,
    llmMaxOutputTokens: 4_096
  });

  assert.equal(saved.accessPermission, "full_disk_access");
  assert.equal(saved.maxToolIterations, 2_000);
  assert.equal(saved.llmModel, "gpt-5");
  assert.equal(store.read().accessPermission, "full_disk_access");
  assert.equal(store.read().maxToolIterations, 2_000);
});

test("AppSettingsStore falls back to workspace_only for invalid content", () => {
  const tempDir = createTempDir("paopao-app-settings-");
  const targetPath = path.join(tempDir, "app-settings.json");
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify({ accessPermission: "unknown" }));

  const store = new AppSettingsStore({
    path: targetPath
  });

  assert.deepEqual(store.read(), {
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
    isTaskPanelCollapsed: false
  });
});
