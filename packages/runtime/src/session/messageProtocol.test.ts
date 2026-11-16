import test from "node:test";
import assert from "node:assert/strict";
import type { TranscriptMessageSnapshot } from "@paopao/shared";
import { normalizeTranscriptForModel } from "./messageProtocol.ts";

function makeMessage(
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

test("normalizeTranscriptForModel drops orphan tool results and duplicate tool uses", () => {
  const messages: TranscriptMessageSnapshot[] = [
    makeMessage({
      sequenceNo: 1,
      role: "tool",
      kind: "tool_result",
      contentText: "orphan",
      contentJson: { toolCallId: "tool_a", toolName: "Read" }
    }),
    makeMessage({
      sequenceNo: 2,
      role: "assistant",
      kind: "tool_use",
      contentText: "Reading file",
      contentJson: {
        toolCallId: "tool_b",
        toolName: "Read",
        input: { file_path: "/tmp/a.txt" }
      }
    }),
    makeMessage({
      sequenceNo: 3,
      role: "assistant",
      kind: "tool_use",
      contentText: "Duplicate read",
      contentJson: {
        toolCallId: "tool_b",
        toolName: "Read",
        input: { file_path: "/tmp/a.txt" }
      }
    }),
    makeMessage({
      sequenceNo: 4,
      role: "tool",
      kind: "tool_result",
      contentText: "file contents",
      contentJson: { toolCallId: "tool_b", toolName: "Read" }
    })
  ];

  const normalized = normalizeTranscriptForModel(messages);

  assert.equal(normalized.droppedOrphanToolResults, 1);
  assert.equal(normalized.droppedDuplicateToolUses, 1);
  assert.deepEqual(normalized.messages, [
    {
      role: "assistant",
      content: "Reading file",
      tool_calls: [
        {
          id: "tool_b",
          type: "function",
          function: {
            name: "Read",
            arguments: JSON.stringify({ file_path: "/tmp/a.txt" })
          }
        }
      ]
    },
    {
      role: "tool",
      tool_call_id: "tool_b",
      content: "file contents"
    }
  ]);
});

test("normalizeTranscriptForModel clears simulated tool-use narration content", () => {
  const messages: TranscriptMessageSnapshot[] = [
    makeMessage({
      sequenceNo: 1,
      role: "assistant",
      kind: "tool_use",
      contentText: "Calling Bash<arg_key>command</arg_key><arg_value>pwd</arg_value>",
      contentJson: {
        toolCallId: "tool_c",
        toolName: "Bash",
        input: { command: "pwd" }
      }
    }),
    makeMessage({
      sequenceNo: 2,
      role: "tool",
      kind: "tool_result",
      contentText: "/tmp/workspace",
      contentJson: { toolCallId: "tool_c", toolName: "Bash" }
    })
  ];

  const normalized = normalizeTranscriptForModel(messages);

  assert.deepEqual(normalized.messages, [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "tool_c",
          type: "function",
          function: {
            name: "Bash",
            arguments: JSON.stringify({ command: "pwd" })
          }
        }
      ]
    },
    {
      role: "tool",
      tool_call_id: "tool_c",
      content: "/tmp/workspace"
    }
  ]);
});

test("normalizeTranscriptForModel microcompacts only older long tool results", () => {
  const messages: TranscriptMessageSnapshot[] = [];

  messages.push(
    makeMessage({
      sequenceNo: 1,
      role: "assistant",
      kind: "tool_use",
      contentText: "Running a large bash command",
      contentJson: {
        toolCallId: "tool_1",
        toolName: "Bash",
        input: { command: "node -e \"process.stdout.write('step-1:' + 'x'.repeat(12050))\"" }
      }
    })
  );
  messages.push(
    makeMessage({
      sequenceNo: 2,
      role: "tool",
      kind: "tool_result",
      contentText: "x".repeat(12050),
      contentJson: { toolCallId: "tool_1", toolName: "Bash" }
    })
  );

  for (let index = 2; index <= 9; index += 1) {
    const toolCallId = `tool_${index}`;
    messages.push(
      makeMessage({
        sequenceNo: index * 2 - 1,
        role: "assistant",
        kind: "tool_use",
        contentText: `Running step ${index}`,
        contentJson: {
          toolCallId,
          toolName: "Bash",
          input: { command: `echo step-${index}` }
        }
      })
    );
    messages.push(
      makeMessage({
        sequenceNo: index * 2,
        role: "tool",
        kind: "tool_result",
        contentText: `step-${index}`,
        contentJson: { toolCallId, toolName: "Bash" }
      })
    );
  }

  const normalized = normalizeTranscriptForModel(messages);
  const toolContents = normalized.messages
    .filter((message) => message.role === "tool")
    .map((message) => message.content);

  assert.equal(normalized.compactedToolResults, 1);
  assert.match(toolContents[0] ?? "", /compact/);
  assert.match(toolContents[0] ?? "", /step-1/);
  assert.equal(toolContents.at(-1), "step-9");
  assert.ok((toolContents[0] ?? "").length < 2_000);
});

test("normalizeTranscriptForModel projects collapsed views for older completed tool calls when collapseContext is enabled", () => {
  const messages: TranscriptMessageSnapshot[] = [];

  // 生成 10 个工具调用轮次
  for (let i = 1; i <= 10; i += 1) {
    const toolCallId = `call_${i}`;
    messages.push(
      makeMessage({
        sequenceNo: i * 2 - 1,
        role: "assistant",
        kind: "tool_use",
        contentText: `Reading file ${i}`,
        contentJson: {
          toolCallId,
          toolName: "Read",
          input: { file_path: `/src/file_${i}.ts` }
        }
      })
    );
    messages.push(
      makeMessage({
        sequenceNo: i * 2,
        role: "tool",
        kind: "tool_result",
        contentText: `Content of file ${i} with long implementation details...`,
        contentJson: { toolCallId, toolName: "Read" }
      })
    );
  }

  // 开启 collapseContext，门槛设为 4 个（即最近 4 个保持完整，前 6 个折叠）
  const normalized = normalizeTranscriptForModel(messages, {
    collapseContext: true,
    collapseThresholdToolCalls: 4
  });

  assert.equal(normalized.collapsedToolCalls, 6);
  const toolMessages = normalized.messages.filter((m) => m.role === "tool");
  assert.equal(toolMessages.length, 10);

  // 前 6 个应该包含 <collapsed_tool_call
  assert.ok(toolMessages[0].content.includes("<collapsed_tool_call"));
  assert.ok(toolMessages[0].content.includes('tool="Read"'));
  assert.ok(toolMessages[5].content.includes("<collapsed_tool_call"));

  // 后 4 个保持原始输出
  assert.ok(!toolMessages[6].content.includes("<collapsed_tool_call"));
  assert.ok(toolMessages[9].content.includes("Content of file 10"));
});

test("normalizeTranscriptForModel does not collapse tool calls when collapseContext is disabled by default", () => {
  const messages: TranscriptMessageSnapshot[] = [];

  for (let i = 1; i <= 10; i += 1) {
    const toolCallId = `call_${i}`;
    messages.push(
      makeMessage({
        sequenceNo: i * 2 - 1,
        role: "assistant",
        kind: "tool_use",
        contentText: `Reading file ${i}`,
        contentJson: {
          toolCallId,
          toolName: "Read",
          input: { file_path: `/src/file_${i}.ts` }
        }
      })
    );
    messages.push(
      makeMessage({
        sequenceNo: i * 2,
        role: "tool",
        kind: "tool_result",
        contentText: `Full content of file ${i}`,
        contentJson: { toolCallId, toolName: "Read" }
      })
    );
  }

  // 默认不传 collapseContext
  const normalized = normalizeTranscriptForModel(messages);

  assert.equal(normalized.collapsedToolCalls, 0);
  const toolMessages = normalized.messages.filter((m) => m.role === "tool");
  assert.equal(toolMessages.length, 10);
  for (let i = 0; i < 10; i += 1) {
    assert.ok(!toolMessages[i].content.includes("<collapsed_tool_call"));
  }
});
