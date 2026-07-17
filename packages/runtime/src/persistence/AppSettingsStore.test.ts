import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppSettingsStore } from "./AppSettingsStore.ts";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("AppSettingsStore returns workspace_only by default", () => {
  const tempDir = createTempDir("paopao-app-settings-");
  const store = new AppSettingsStore({
    path: path.join(tempDir, "app-settings.json")
  });

  assert.deepEqual(store.read(), {
    accessPermission: "workspace_only",
    llmBaseUrl: "",
    llmApiKey: "",
    llmModel: "",
    llmContextWindowTokens: 128_000,
    llmMaxOutputTokens: 8_192,
    maxToolIterations: 1_000,
    isTaskPanelCollapsed: false
  });
});

test("AppSettingsStore persists full_disk_access", () => {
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

  assert.deepEqual(saved, {
    accessPermission: "full_disk_access",
    llmBaseUrl: "https://example.com/v1",
    llmApiKey: "api-key",
    llmModel: "astron-code-latest",
    llmContextWindowTokens: 256_000,
    llmMaxOutputTokens: 16_384,
    maxToolIterations: 2_000,
    isTaskPanelCollapsed: true
  });
  assert.deepEqual(store.read(), {
    accessPermission: "full_disk_access",
    llmBaseUrl: "https://example.com/v1",
    llmApiKey: "api-key",
    llmModel: "astron-code-latest",
    llmContextWindowTokens: 256_000,
    llmMaxOutputTokens: 16_384,
    maxToolIterations: 2_000,
    isTaskPanelCollapsed: true
  });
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
    llmBaseUrl: "",
    llmApiKey: "",
    llmModel: "",
    llmContextWindowTokens: 128_000,
    llmMaxOutputTokens: 8_192,
    maxToolIterations: 1_000,
    isTaskPanelCollapsed: false
  });
});
