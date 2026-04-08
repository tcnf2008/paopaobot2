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
