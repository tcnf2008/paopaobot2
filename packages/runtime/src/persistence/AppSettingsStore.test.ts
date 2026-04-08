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
    accessPermission: "workspace_only"
  });
});

test("AppSettingsStore persists full_disk_access", () => {
  const tempDir = createTempDir("paopao-app-settings-");
  const store = new AppSettingsStore({
    path: path.join(tempDir, "app-settings.json")
  });

  const saved = store.write({
    accessPermission: "full_disk_access"
  });

  assert.deepEqual(saved, {
    accessPermission: "full_disk_access"
  });
  assert.deepEqual(store.read(), {
    accessPermission: "full_disk_access"
  });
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
    accessPermission: "workspace_only"
  });
});
