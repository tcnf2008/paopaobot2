import test from "node:test";
import assert from "node:assert/strict";
import type { TranscriptMessageSnapshot } from "@paopao/shared";
import {
  findSafeCompactionBoundary,
  isSafeCompactionCutoff,
  repairTranscriptForRuntime
} from "./transcriptProtocol.ts";

function createMsg(
  partial: Partial<TranscriptMessageSnapshot> & Pick<TranscriptMessageSnapshot, "role" | "kind" | "contentText">
): TranscriptMessageSnapshot {
  return {
    id: partial.id ?? `msg_${Math.random().toString(36).slice(2, 8)}`,
    sessionId: partial.sessionId ?? "session_1",
    sequenceNo: partial.sequenceNo ?? 1,
    role: partial.role,
    kind: partial.kind,
    contentText: partial.contentText,
    contentJson: partial.contentJson ?? null,
    createdAt: partial.createdAt ?? new Date().toISOString()
  };
}

test("findSafeCompactionBoundary returns 0 when message count <= desiredRetainCount", () => {
  const messages: TranscriptMessageSnapshot[] = [
    createMsg({ sequenceNo: 1, role: "user", kind: "text", contentText: "hello" }),
    createMsg({ sequenceNo: 2, role: "assistant", kind: "text", contentText: "hi" })
  ];

  const result = findSafeCompactionBoundary(messages, 5);
  assert.equal(result.cutoffIndex, 0);
  assert.equal(result.safe, true);
  assert.equal(result.reason, "messages_within_retain_count");
});

test("isSafeCompactionCutoff rejects cutting when retained section starts with tool_result", () => {
  const messages: TranscriptMessageSnapshot[] = [
    createMsg({ sequenceNo: 1, role: "user", kind: "text", contentText: "run" }),
    createMsg({
      sequenceNo: 2,
      role: "assistant",
      kind: "tool_use",
      contentText: "running",
      contentJson: { toolCallId: "call_1", toolName: "Bash" }
    }),
    createMsg({
      sequenceNo: 3,
      role: "tool",
      kind: "tool_result",
      contentText: "result_1",
      contentJson: { toolCallId: "call_1", toolName: "Bash" }
    }),
    createMsg({ sequenceNo: 4, role: "assistant", kind: "text", contentText: "done" })
  ];

  // 切点在 2: 保留区以 sequenceNo: 3 (tool_result) 开始，这是非法的
  const check = isSafeCompactionCutoff(messages, 2);
  assert.equal(check.safe, false);
  assert.equal(check.reason, "retained_starts_with_tool_result");
});

test("isSafeCompactionCutoff rejects cutting when compacted section ends with unclosed tool_use", () => {
  const messages: TranscriptMessageSnapshot[] = [
    createMsg({ sequenceNo: 1, role: "user", kind: "text", contentText: "run" }),
    createMsg({
      sequenceNo: 2,
      role: "assistant",
      kind: "tool_use",
      contentText: "running",
      contentJson: { toolCallId: "call_1", toolName: "Bash" }
    }),
    createMsg({
      sequenceNo: 3,
      role: "tool",
      kind: "tool_result",
      contentText: "result_1",
      contentJson: { toolCallId: "call_1", toolName: "Bash" }
    })
  ];

  // 切点在 2: 压缩区末尾为 tool_use (call_1)，而其 tool_result 在保留区
  const check = isSafeCompactionCutoff(messages, 2);
  assert.equal(check.safe, false);
});

test("findSafeCompactionBoundary backtracks to safe user turn boundary without breaking tool calls", () => {
  // 构建消息流：
  // 0: user "turn 1"
  // 1: assistant tool_use call_1
  // 2: tool tool_result call_1
  // 3: assistant "turn 1 done"
  // 4: user "turn 2"
  // 5: assistant tool_use call_2
  // 6: tool tool_result call_2
  // 7: assistant "turn 2 done"
  // 8: user "turn 3"
  // 9: assistant "turn 3 done"
  const messages: TranscriptMessageSnapshot[] = [
    createMsg({ sequenceNo: 1, role: "user", kind: "text", contentText: "turn 1" }),
    createMsg({
      sequenceNo: 2,
      role: "assistant",
      kind: "tool_use",
      contentText: "calling 1",
      contentJson: { toolCallId: "call_1", toolName: "Read" }
    }),
    createMsg({
      sequenceNo: 3,
      role: "tool",
      kind: "tool_result",
      contentText: "res 1",
      contentJson: { toolCallId: "call_1", toolName: "Read" }
    }),
    createMsg({ sequenceNo: 4, role: "assistant", kind: "text", contentText: "turn 1 done" }),
    createMsg({ sequenceNo: 5, role: "user", kind: "text", contentText: "turn 2" }),
    createMsg({
      sequenceNo: 6,
      role: "assistant",
      kind: "tool_use",
      contentText: "calling 2",
      contentJson: { toolCallId: "call_2", toolName: "Bash" }
    }),
    createMsg({
      sequenceNo: 7,
      role: "tool",
      kind: "tool_result",
      contentText: "res 2",
      contentJson: { toolCallId: "call_2", toolName: "Bash" }
    }),
    createMsg({ sequenceNo: 8, role: "assistant", kind: "text", contentText: "turn 2 done" }),
    createMsg({ sequenceNo: 9, role: "user", kind: "text", contentText: "turn 3" }),
    createMsg({ sequenceNo: 10, role: "assistant", kind: "text", contentText: "turn 3 done" })
  ];

  // 期望保留 4 条消息：targetIndex = 10 - 4 = 6（正好落在 tool_result call_2 上！）
  // 算法必须回溯到 4（即 user "turn 2" 的起始位置）
  const result = findSafeCompactionBoundary(messages, 4);

  assert.equal(result.safe, true);
  assert.equal(result.cutoffIndex, 4);
  assert.equal(messages[result.cutoffIndex].contentText, "turn 2");
  assert.equal(result.reason, "aligned_user_turn_boundary");
});

test("isSafeCompactionCutoff allows cutting at closed tool step boundary", () => {
  const messages: TranscriptMessageSnapshot[] = [
    createMsg({ sequenceNo: 1, role: "user", kind: "text", contentText: "run" }),
    createMsg({ sequenceNo: 2, role: "assistant", kind: "tool_use", contentText: "step 1", contentJson: { toolCallId: "call_1", toolName: "Read" } }),
    createMsg({ sequenceNo: 3, role: "tool", kind: "tool_result", contentText: "res 1", contentJson: { toolCallId: "call_1", toolName: "Read" } }),
    createMsg({ sequenceNo: 4, role: "assistant", kind: "tool_use", contentText: "step 2", contentJson: { toolCallId: "call_2", toolName: "Bash" } }),
    createMsg({ sequenceNo: 5, role: "tool", kind: "tool_result", contentText: "res 2", contentJson: { toolCallId: "call_2", toolName: "Bash" } })
  ];

  // 切点在 3: 压缩区包含完整闭合的 call_1，保留区从 call_2 的 assistant tool_use 开始
  const check = isSafeCompactionCutoff(messages, 3);
  assert.equal(check.safe, true);
  assert.equal(check.reason, "safe");
});

test("findSafeCompactionBoundary backtracks through a long tool chain (> 8 calls) to find user turn", () => {
  const messages: TranscriptMessageSnapshot[] = [];
  // 0: user turn 1
  messages.push(createMsg({ sequenceNo: 1, role: "user", kind: "text", contentText: "user task 1" }));
  // 模拟连续 12 个 tool call（共 24 条消息）
  for (let i = 1; i <= 12; i += 1) {
    messages.push(
      createMsg({
        sequenceNo: i * 2,
        role: "assistant",
        kind: "tool_use",
        contentText: `call ${i}`,
        contentJson: { toolCallId: `call_${i}`, toolName: "Read" }
      })
    );
    messages.push(
      createMsg({
        sequenceNo: i * 2 + 1,
        role: "tool",
        kind: "tool_result",
        contentText: `res ${i}`,
        contentJson: { toolCallId: `call_${i}`, toolName: "Read" }
      })
    );
  }
  // 第 25 条消息：turn 1 结束
  messages.push(createMsg({ sequenceNo: 26, role: "assistant", kind: "text", contentText: "turn 1 finished" }));
  // 第 26 条消息：user turn 2（索引 26）
  const userTurn2Index = messages.length;
  messages.push(createMsg({ sequenceNo: 27, role: "user", kind: "text", contentText: "user task 2" }));
  // 紧接着 turn 2 的 3 个 tool call
  for (let i = 13; i <= 15; i += 1) {
    messages.push(
      createMsg({
        sequenceNo: i * 2 + 2,
        role: "assistant",
        kind: "tool_use",
        contentText: `call ${i}`,
        contentJson: { toolCallId: `call_${i}`, toolName: "Bash" }
      })
    );
    messages.push(
      createMsg({
        sequenceNo: i * 2 + 3,
        role: "tool",
        kind: "tool_result",
        contentText: `res ${i}`,
        contentJson: { toolCallId: `call_${i}`, toolName: "Bash" }
      })
    );
  }
  // 此时消息总数约为 33 条。若设定 desiredRetainCount = 5，targetIndex = 33 - 5 = 28（落在 turn 2 的 tool_use/result 内部）。
  // 从 28 回溯到 userTurn2Index（26）是 2 步；
  // 但若 desiredRetainCount = 10，targetIndex = 23（落在 turn 1 的第 11 个 tool call 上）！
  // 此时距离最近的 user 消息 userTurn2Index 是在向后，而向前回溯距离 user task 1（索引 0）有 23 步（远大于 8！）。
  // 算法应向前穿透回溯到无法切分（因为索引 0 前无可压缩），并向后找到索引 26（user task 2），或者切在 userTurn2Index！
  const result = findSafeCompactionBoundary(messages, 6);
  assert.equal(result.safe, true);
  assert.equal(result.cutoffIndex, userTurn2Index);
  assert.equal(messages[result.cutoffIndex].contentText, "user task 2");
});

test("findSafeCompactionBoundary safely compacts single-prompt multi-step tasks without user turn deadlock", () => {
  const messages: TranscriptMessageSnapshot[] = [];
  // 索引 0: 唯一的初始用户指令
  messages.push(createMsg({ sequenceNo: 1, role: "user", kind: "text", contentText: "单指令长程任务：重构数据库并测试" }));

  // 连续执行 20 轮工具调用（产生 40 条 assistant / tool 消息，共 41 条消息）
  for (let i = 1; i <= 20; i += 1) {
    messages.push(
      createMsg({
        sequenceNo: i * 2,
        role: "assistant",
        kind: "tool_use",
        contentText: `step ${i}`,
        contentJson: { toolCallId: `call_${i}`, toolName: "Bash" }
      })
    );
    messages.push(
      createMsg({
        sequenceNo: i * 2 + 1,
        role: "tool",
        kind: "tool_result",
        contentText: `result ${i}`,
        contentJson: { toolCallId: `call_${i}`, toolName: "Bash" }
      })
    );
  }

  // 消息总数 41 条，期望保留 10 条（targetIndex = 41 - 10 = 31）
  const result = findSafeCompactionBoundary(messages, 10);

  // 绝不能死锁返回 0！必须成功切在已闭合的工具步边界
  assert.equal(result.safe, true);
  assert.ok(result.cutoffIndex > 0 && result.cutoffIndex < messages.length);
  assert.equal(result.reason, "aligned_tool_step_boundary");

  // 验证切点前后的原子性：
  // 1. 保留区首条消息不能是 tool_result
  assert.notEqual(messages[result.cutoffIndex].role, "tool");
  assert.notEqual(messages[result.cutoffIndex].kind, "tool_result");

  // 2. 压缩区末尾消息必须是已闭合的 tool_result
  const compactedLast = messages[result.cutoffIndex - 1];
  assert.equal(compactedLast.kind, "tool_result");

  // 3. 验证保留区与压缩区之间没有任何跨边界的孤立/未闭合 tool call
  const check = isSafeCompactionCutoff(messages, result.cutoffIndex);
  assert.equal(check.safe, true);
});

test("repairTranscriptForRuntime writes recovered tool result under workspace.id instead of workspace.rootPath", () => {
  const appendedCalls: Array<{ workspaceRef: string; sessionId: string }> = [];
  const fakeStore = {
    appendMessage(workspaceRef: string, sessionId: string, input: Record<string, unknown>) {
      appendedCalls.push({ workspaceRef, sessionId });
      return createMsg({
        sequenceNo: 3,
        role: input.role as TranscriptMessageSnapshot["role"],
        kind: input.kind as TranscriptMessageSnapshot["kind"],
        contentText: String(input.contentText ?? ""),
        metadata: (input.metadata as Record<string, unknown>) ?? null,
        contentJson: (input.contentJson as Record<string, unknown>) ?? null
      });
    }
  } as any;

  const messages: TranscriptMessageSnapshot[] = [
    createMsg({ sequenceNo: 1, role: "user", kind: "text", contentText: "run" }),
    createMsg({
      sequenceNo: 2,
      role: "assistant",
      kind: "tool_use",
      contentText: "calling",
      contentJson: { toolCallId: "call_interrupted", toolName: "Read" }
    })
  ];

  const repaired = repairTranscriptForRuntime({
    transcriptStore: fakeStore,
    workspace: {
      id: "ws_custom_multifolder",
      name: "Multi",
      rootPath: "/tmp/some-other-root",
      folders: [],
      defaultFolderId: null,
      createdAt: new Date().toISOString(),
      lastOpenedAt: null
    },
    sessionId: "session_1",
    messages
  });

  assert.equal(repaired.appendedMessages.length, 1);
  assert.deepEqual(appendedCalls, [{ workspaceRef: "ws_custom_multifolder", sessionId: "session_1" }]);
});

test("findSafeCompactionBoundary does not backtrack to an ancient user turn across a long tool chain", () => {
  const messages: TranscriptMessageSnapshot[] = [];
  let seq = 1;

  // 第 1 轮很短的对话（索引 0..3）
  messages.push(
    createMsg({ sequenceNo: seq++, role: "user", kind: "text", contentText: "turn 1" }),
    createMsg({ sequenceNo: seq++, role: "assistant", kind: "text", contentText: "turn 1 reply" })
  );

  // 第 2 轮用户输入（索引 2），随后紧跟 40 轮工具调用（80 条消息）
  const turn2UserIndex = messages.length;
  messages.push(createMsg({ sequenceNo: seq++, role: "user", kind: "text", contentText: "turn 2 long task" }));
  for (let i = 1; i <= 40; i += 1) {
    messages.push(
      createMsg({
        sequenceNo: seq++,
        role: "assistant",
        kind: "tool_use",
        contentText: `step ${i}`,
        contentJson: { toolCallId: `long_call_${i}`, toolName: "Read" }
      }),
      createMsg({
        sequenceNo: seq++,
        role: "tool",
        kind: "tool_result",
        contentText: `res ${i}`,
        contentJson: { toolCallId: `long_call_${i}`, toolName: "Read" }
      })
    );
  }

  // 共 83 条消息，desiredRetainCount=12，targetIndex=71。
  // 不应一路回溯到索引 2（只压缩 2 条消息），而应切在 targetIndex 附近的已闭合工具步边界。
  const result = findSafeCompactionBoundary(messages, 12);
  assert.equal(result.safe, true);
  assert.ok(result.cutoffIndex > turn2UserIndex + 30, `expected cutoffIndex near targetIndex, got ${result.cutoffIndex}`);
  assert.equal(result.reason, "aligned_tool_step_boundary");
  assert.equal(isSafeCompactionCutoff(messages, result.cutoffIndex).safe, true);
});
