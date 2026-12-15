import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionMemoryStore } from "./SessionMemoryStore.ts";
import { StorageLayout } from "./storageLayout.ts";

test("SessionMemoryStore.truncateMemory cleans up stale memory file on sequence rollback", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-memory-test-"));
  try {
    const storageLayout = new StorageLayout({
      dataRoot: tempDir,
      workspaceIdFromRoot: (root) => path.basename(root)
    });
    const store = new SessionMemoryStore({
      nowIso: () => "2026-11-24T16:00:00.000Z",
      storageLayout
    });

    const workspaceRoot = path.join(tempDir, "test-workspace");
    const sessionId = "session_123";

    // 写入 sequenceNo = 10 的 session memory
    store.writeMemory(workspaceRoot, {
      sessionId,
      upToSequenceNo: 10,
      content: "# Current State\nFinished step 10."
    });

    const initial = store.readMemory(workspaceRoot, sessionId);
    assert.ok(initial);
    assert.equal(initial.upToSequenceNo, 10);
    assert.equal(initial.content, "# Current State\nFinished step 10.");

    // 当会话截断至 sequenceNo = 12 (大于当前已记录的 sequenceNo 10) 时，不应删除
    store.truncateMemory(workspaceRoot, sessionId, 12);
    assert.ok(store.readMemory(workspaceRoot, sessionId));

    // 当会话截断至 sequenceNo = 5 (小于已记录的 sequenceNo 10) 时，应彻底删除，避免残留未来幻觉
    store.truncateMemory(workspaceRoot, sessionId, 5);
    assert.equal(store.readMemory(workspaceRoot, sessionId), null);

    // 重新写入后再测试 upToSequenceNo === 0 的清空场景
    store.writeMemory(workspaceRoot, {
      sessionId,
      upToSequenceNo: 5,
      content: "# Current State\nStep 5."
    });
    assert.ok(store.readMemory(workspaceRoot, sessionId));
    store.truncateMemory(workspaceRoot, sessionId, 0);
    assert.equal(store.readMemory(workspaceRoot, sessionId), null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SessionMemoryStore persists and reads source marker (llm vs fallback)", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-memory-source-test-"));
  try {
    const storageLayout = new StorageLayout({
      dataRoot: tempDir,
      workspaceIdFromRoot: (root) => path.basename(root)
    });
    const store = new SessionMemoryStore({
      nowIso: () => "2026-11-24T16:00:00.000Z",
      storageLayout
    });
    const workspaceRoot = path.join(tempDir, "ws");
    store.writeMemory(workspaceRoot, {
      sessionId: "s_fallback",
      upToSequenceNo: 8,
      content: "# Current State\nFallback",
      source: "fallback"
    });
    assert.equal(store.readMemory(workspaceRoot, "s_fallback")?.source, "fallback");

    store.writeMemory(workspaceRoot, {
      sessionId: "s_fallback",
      upToSequenceNo: 12,
      content: "# Current State\nLLM summary",
      source: "llm"
    });
    assert.equal(store.readMemory(workspaceRoot, "s_fallback")?.source, "llm");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
