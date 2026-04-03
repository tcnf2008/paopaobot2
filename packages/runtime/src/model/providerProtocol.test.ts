import test from "node:test";
import assert from "node:assert/strict";
import { buildQueryTurnDecisionFromToolCall } from "./providerProtocol.ts";
import type { QueryTurnTrace } from "./types.ts";

const trace: QueryTurnTrace = {
  request: {
    provider: "test",
    model: "fake-model",
    baseUrl: "http://localhost",
    workspaceRoot: "/tmp/workspace",
    iterationNo: 1,
    systemPrompt: "system",
    availableToolNames: ["Read"],
    toolDefinitionsJson: "[]",
    transcriptDebugText: "1. user",
    transcriptMessageCount: 1,
    transcriptMessages: [],
    compacted: false
  },
  response: {
    finishReason: "tool_calls",
    assistantText: "Using Read",
    selectedToolName: "Read",
    selectedArgumentsJson: "{\"file_path\":\"/tmp/a.txt\"}",
    streamed: true
  }
};

test("buildQueryTurnDecisionFromToolCall maps a parsed tool call into a tool plan", () => {
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot: "/tmp/workspace",
    toolCall: {
      id: "tool_1",
      type: "function",
      function: {
        name: "Read",
        arguments: "{\"file_path\":\"/tmp/workspace/src/index.ts\"}"
      }
    },
    assistantText: "Using Read",
    finishReason: "tool_calls",
    turnLabel: "provider",
    trace
  });

  assert.equal(decision.plan?.toolName, "Read");
  assert.equal(decision.toolCallId, "tool_1");
  assert.deepEqual(decision.plan?.input, {
    file_path: "/tmp/workspace/src/index.ts",
    offset: undefined,
    limit: undefined
  });
});

test("buildQueryTurnDecisionFromToolCall rejects invalid tool argument JSON", () => {
  assert.throws(
    () =>
      buildQueryTurnDecisionFromToolCall({
        workspaceRoot: "/tmp/workspace",
        toolCall: {
          id: "tool_1",
          type: "function",
          function: {
            name: "Read",
            arguments: "{bad-json"
          }
        },
        assistantText: "Using Read",
        finishReason: "tool_calls",
        turnLabel: "provider",
        trace
      }),
    /invalid JSON arguments/
  );
});
