import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TranscriptStore } from "./TranscriptStore.ts";
import { StorageLayout } from "./storageLayout.ts";

test("TranscriptStore appends messages with thought and truncates correctly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-test-"));
  const storageLayout = new StorageLayout({
    dataRoot: tmpDir,
    skillsRoot: path.join(tmpDir, "skills"),
    workspaceIdFromRoot: () => "ws_test"
  });

  let idCounter = 0;
  const store = new TranscriptStore({
    createId: (prefix) => `${prefix}_${++idCounter}`,
    nowIso: () => new Date().toISOString(),
    storageLayout
  });

  const sessionId = "session_test_truncate";
  const m1 = store.appendMessage(tmpDir, sessionId, {
    role: "user",
    kind: "text",
    contentText: "Hello 1"
  });
  const m2 = store.appendMessage(tmpDir, sessionId, {
    role: "assistant",
    kind: "text",
    contentText: "Response 1",
    thought: "Thinking deeply about response 1"
  });
  const m3 = store.appendMessage(tmpDir, sessionId, {
    role: "user",
    kind: "text",
    contentText: "Hello 2"
  });
  const m4 = store.appendMessage(tmpDir, sessionId, {
    role: "assistant",
    kind: "text",
    contentText: "Response 2"
  });

  assert.equal(m2.thought, "Thinking deeply about response 1");
  const all = store.listMessages(tmpDir, sessionId);
  assert.equal(all.length, 4);

  // 截断到 sequenceNo = 2
  const kept = store.truncateMessages(tmpDir, sessionId, 2);
  assert.equal(kept.length, 2);
  assert.equal(kept[0].contentText, "Hello 1");
  assert.equal(kept[1].contentText, "Response 1");
  assert.equal(kept[1].thought, "Thinking deeply about response 1");

  // 重新读取磁盘也确认已截断
  const fromDisk = store.listMessages(tmpDir, sessionId);
  assert.equal(fromDisk.length, 2);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
