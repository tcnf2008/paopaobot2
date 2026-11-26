import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TranscriptStore } from "./TranscriptStore.ts";
import { SessionStore } from "./SessionStore.ts";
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

test("TranscriptStore compacts heavy trace fields on write and legacy read", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-trace-test-"));
  try {
    const storageLayout = new StorageLayout({
      dataRoot: tmpDir,
      skillsRoot: path.join(tmpDir, "skills"),
      workspaceIdFromRoot: () => "ws_trace"
    });
    let idCounter = 0;
    const store = new TranscriptStore({
      createId: (prefix) => `${prefix}_${++idCounter}`,
      nowIso: () => "2026-11-26T10:00:00.000Z",
      storageLayout
    });

    const hugeText = "X".repeat(50_000);
    const heavyTrace = {
      durationMs: 1234,
      request: {
        provider: "openai-compatible",
        model: "glm-5",
        baseUrl: "https://example.com/v1",
        modelId: "model_1",
        thinkingEffort: "medium",
        workspaceRoot: tmpDir,
        iterationNo: 3,
        systemPrompt: hugeText,
        availableToolNames: ["Read", "Write"],
        toolDefinitionsJson: hugeText,
        transcriptDebugText: hugeText,
        transcriptMessageCount: 12,
        transcriptMessages: [{ role: "user", content: hugeText }],
        compacted: false,
        transportRequestBodyJson: hugeText
      },
      response: {
        finishReason: "stop",
        assistantText: hugeText,
        thought: hugeText,
        selectedToolName: "Read",
        selectedArgumentsJson: hugeText,
        streamed: true,
        transportResponseStatus: 200,
        transportResponseBodyText: hugeText
      }
    };

    const sessionId = "session_trace_compact";
    const written = store.appendMessage(tmpDir, sessionId, {
      role: "assistant",
      kind: "text",
      contentText: "Done.",
      metadata: {
        modelId: "model_1",
        model: "glm-5",
        thinkingEffort: "medium",
        trace: heavyTrace
      },
      contentJson: { trace: heavyTrace }
    });

    const jsonlPath = storageLayout.getMainTranscriptPath(tmpDir, sessionId);
    const rawLine = fs.readFileSync(jsonlPath, "utf8").trim();
    assert.ok(rawLine.length < 2_000, `Expected compact line, got ${rawLine.length} chars`);
    const rawParsed = JSON.parse(rawLine) as Record<string, unknown>;
    assert.equal("contentJson" in rawParsed, false, "Redundant contentJson should be omitted on disk");

    const writtenTrace = (written.metadata as Record<string, unknown>).trace as Record<string, unknown>;
    assert.equal(writtenTrace.durationMs, 1234);
    assert.equal((writtenTrace.request as Record<string, unknown>).model, "glm-5");
    assert.equal((writtenTrace.request as Record<string, unknown>).systemPrompt, undefined);
    assert.equal((writtenTrace.response as Record<string, unknown>).finishReason, "stop");
    assert.equal((writtenTrace.response as Record<string, unknown>).transportResponseBodyText, undefined);
    assert.deepEqual(written.contentJson, written.metadata);

    // 模拟历史大文件：metadata.trace 与 contentJson.trace 都包含巨型原始字段
    const legacySessionId = "session_trace_legacy";
    const legacyPath = storageLayout.getMainTranscriptPath(tmpDir, legacySessionId);
    storageLayout.ensureDir(legacyPath);
    fs.writeFileSync(
      legacyPath,
      `${JSON.stringify({
        id: "msg_legacy_1",
        sessionId: legacySessionId,
        sequenceNo: 1,
        role: "assistant",
        kind: "text",
        content: [{ type: "text", text: "Legacy reply" }],
        contentText: "Legacy reply",
        metadata: { model: "glm-4", trace: heavyTrace },
        contentJson: { trace: heavyTrace },
        createdAt: "2026-11-26T09:00:00.000Z"
      })}\n`,
      "utf8"
    );

    const legacyMessages = store.listMessages(tmpDir, legacySessionId);
    assert.equal(legacyMessages.length, 1);
    const legacyTrace = (legacyMessages[0].metadata as Record<string, unknown>).trace as Record<string, unknown>;
    assert.equal(legacyTrace.durationMs, 1234);
    assert.equal((legacyTrace.request as Record<string, unknown>).systemPrompt, undefined);
    assert.equal(
      ((legacyMessages[0].contentJson as Record<string, unknown>).trace as Record<string, unknown>).durationMs,
      1234
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TranscriptStore reads chunked UTF-8 JSONL without trailing newline and stops on corrupt tail", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-chunk-test-"));
  try {
    const storageLayout = new StorageLayout({
      dataRoot: tmpDir,
      skillsRoot: path.join(tmpDir, "skills"),
      workspaceIdFromRoot: () => "ws_chunk"
    });
    const sessionId = "session_chunked_utf8";
    const transcriptPath = storageLayout.getMainTranscriptPath(tmpDir, sessionId);
    storageLayout.ensureDir(transcriptPath);

    const rows = [
      {
        id: "msg_1",
        sessionId,
        sequenceNo: 1,
        role: "user",
        kind: "text",
        content: [{ type: "text", text: "第一条包含多字节中文和表情🚀的测试消息" }],
        contentText: "第一条包含多字节中文和表情🚀的测试消息",
        createdAt: "2026-11-26T10:00:00.000Z"
      },
      {
        id: "msg_2",
        sessionId,
        sequenceNo: 2,
        role: "assistant",
        kind: "text",
        content: [{ type: "text", text: "第二条回复：跨块边界 UTF-8 字符不应乱码 ✅" }],
        contentText: "第二条回复：跨块边界 UTF-8 字符不应乱码 ✅",
        createdAt: "2026-11-26T10:00:01.000Z"
      }
    ];
    // 末尾故意不带换行符
    fs.writeFileSync(transcriptPath, rows.map((row) => JSON.stringify(row)).join("\n"), "utf8");

    const store = new TranscriptStore({
      createId: (prefix) => prefix,
      nowIso: () => "2026-11-26T10:00:00.000Z",
      storageLayout,
      readChunkSizeBytes: 37
    });

    const loaded = store.listMessages(tmpDir, sessionId);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].contentText, "第一条包含多字节中文和表情🚀的测试消息");
    assert.equal(loaded[1].contentText, "第二条回复：跨块边界 UTF-8 字符不应乱码 ✅");

    // 追加半截损坏的尾行，应安全解析前两条并忽略残损行
    fs.appendFileSync(transcriptPath, '\n{"id":"msg_broken","sequenceNo":3', "utf8");
    store.evictSession(tmpDir, sessionId);
    const loadedWithBrokenTail = store.listMessages(tmpDir, sessionId);
    assert.equal(loadedWithBrokenTail.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TranscriptStore bounds LRU messageCache and keeps getRecoverySnapshot out of cache", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-lru-test-"));
  try {
    const storageLayout = new StorageLayout({
      dataRoot: tmpDir,
      skillsRoot: path.join(tmpDir, "skills"),
      workspaceIdFromRoot: () => "ws_lru"
    });
    let idCounter = 0;
    const store = new TranscriptStore({
      createId: (prefix) => `${prefix}_${++idCounter}`,
      nowIso: () => "2026-11-26T10:00:00.000Z",
      storageLayout,
      maxCachedSessions: 2
    });

    store.appendMessage(tmpDir, "s1", { role: "user", kind: "text", contentText: "s1" });
    store.appendMessage(tmpDir, "s2", { role: "user", kind: "text", contentText: "s2" });
    // 刷新 s1 为最近使用，随后加载 s3，应淘汰 s2
    assert.equal(store.listMessages(tmpDir, "s1").length, 1);
    store.appendMessage(tmpDir, "s3", { role: "user", kind: "text", contentText: "s3" });

    assert.equal(store.getCachedMessageCount(tmpDir, "s1"), 1);
    assert.equal(store.getCachedMessageCount(tmpDir, "s2"), null);
    assert.equal(store.getCachedMessageCount(tmpDir, "s3"), 1);

    // 未缓存会话调用 getRecoverySnapshot 不应污染 messageCache
    const recoveryS2 = store.getRecoverySnapshot(tmpDir, "s2");
    assert.equal(recoveryS2?.latestUserPrompt, "s2");
    assert.equal(store.getCachedMessageCount(tmpDir, "s2"), null);

    store.evictSession(tmpDir, "s1");
    assert.equal(store.getCachedMessageCount(tmpDir, "s1"), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SessionStore hydrateSession uses stored fast path for settled sessions and recovers dirty ones", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-fastpath-test-"));
  try {
    const storageLayout = new StorageLayout({
      dataRoot: tmpDir,
      skillsRoot: path.join(tmpDir, "skills"),
      workspaceIdFromRoot: () => "ws_fast"
    });
    let idCounter = 0;
    const writerTranscriptStore = new TranscriptStore({
      createId: (prefix) => `${prefix}_${++idCounter}`,
      nowIso: () => "2026-11-26T10:00:00.000Z",
      storageLayout
    });
    const writerSessionStore = new SessionStore({
      createId: (prefix) => `${prefix}_${++idCounter}`,
      nowIso: () => "2026-11-26T10:00:00.000Z",
      storageLayout,
      transcriptStore: writerTranscriptStore
    });

    const workspace = writerSessionStore.upsertWorkspace(tmpDir);
    const settledSession = writerSessionStore.createSession(workspace, { title: "已结束会话" });
    writerTranscriptStore.appendMessage(workspace.id, settledSession.id, {
      role: "user",
      kind: "text",
      contentText: "hello"
    });
    writerTranscriptStore.appendMessage(workspace.id, settledSession.id, {
      role: "assistant",
      kind: "text",
      contentText: "world"
    });
    writerSessionStore.updateSession(workspace.id, settledSession.id, {
      status: "idle",
      messageCount: 2,
      latestUserPrompt: "hello",
      lastMessageAt: "2026-11-26T10:00:00.000Z"
    });

    // 确保 session.json mtime 严格晚于 transcript mtime
    const settledTranscriptPath = storageLayout.getMainTranscriptPath(workspace.id, settledSession.id);
    const settledSessionPath = storageLayout.getSessionStatePath(workspace.id, settledSession.id);
    const olderTime = new Date("2026-11-26T09:59:00.000Z");
    const newerTime = new Date("2026-11-26T10:00:00.000Z");
    fs.utimesSync(settledTranscriptPath, olderTime, olderTime);
    fs.utimesSync(settledSessionPath, newerTime, newerTime);

    const runningSession = writerSessionStore.createSession(workspace, { title: "中断会话" });
    writerTranscriptStore.appendMessage(workspace.id, runningSession.id, {
      role: "user",
      kind: "text",
      contentText: "pending prompt"
    });
    writerSessionStore.updateSession(workspace.id, runningSession.id, {
      status: "querying_model",
      messageCount: 1,
      latestUserPrompt: "pending prompt"
    });

    // 模拟冷启动：全新 Store 实例
    const coldTranscriptStore = new TranscriptStore({
      createId: (prefix) => `${prefix}_${++idCounter}`,
      nowIso: () => "2026-11-26T10:00:00.000Z",
      storageLayout
    });
    const recoveryCalls: string[] = [];
    const originalGetRecoverySnapshot = coldTranscriptStore.getRecoverySnapshot.bind(coldTranscriptStore);
    coldTranscriptStore.getRecoverySnapshot = (rootPath, sessionId) => {
      recoveryCalls.push(sessionId);
      return originalGetRecoverySnapshot(rootPath, sessionId);
    };

    const coldSessionStore = new SessionStore({
      createId: (prefix) => `${prefix}_${++idCounter}`,
      nowIso: () => "2026-11-26T10:00:00.000Z",
      storageLayout,
      transcriptStore: coldTranscriptStore
    });

    const sessions = coldSessionStore.listSessions(workspace.id);
    assert.equal(sessions.length, 2);
    assert.deepEqual(recoveryCalls, [runningSession.id]);
    assert.equal(coldTranscriptStore.getCachedMessageCount(workspace.id, settledSession.id), null);
    assert.equal(coldTranscriptStore.getCachedMessageCount(workspace.id, runningSession.id), null);

    // 同进程新增消息但尚未更新 session.json 时，应绕过快路径同步出最新消息数
    coldTranscriptStore.appendMessage(workspace.id, settledSession.id, {
      role: "user",
      kind: "text",
      contentText: "new turn"
    });
    const refreshedSettled = coldSessionStore.getSession(workspace.id, settledSession.id);
    assert.equal(refreshedSettled?.messageCount, 3);
    assert.equal(refreshedSettled?.status, "resuming");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
