import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  buildQueryTurnDecisionFromToolCall,
  buildQueryTurnDecisionFromToolCalls
} from "./providerProtocol.ts";
import type { QueryTurnTrace } from "./types.ts";

const workspaceRoot = path.resolve("/tmp/workspace");
const targetFile = path.join(workspaceRoot, "src", "index.ts");

const trace: QueryTurnTrace = {
  request: {
    provider: "test",
    model: "fake-model",
    baseUrl: "http://localhost",
    workspaceRoot,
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
    selectedArgumentsJson: JSON.stringify({ file_path: path.resolve("/tmp/a.txt") }),
    streamed: true
  }
};

test("buildQueryTurnDecisionFromToolCall maps a parsed tool call into a tool plan", () => {
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot,
    toolCall: {
      id: "tool_1",
      type: "function",
      function: {
        name: "Read",
        arguments: JSON.stringify({ file_path: targetFile })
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
    file_path: targetFile,
    offset: undefined,
    limit: undefined,
    read_all: undefined
  });
});

test("buildQueryTurnDecisionFromToolCall allows session scratch paths when configured", () => {
  const sessionScratchFile = path.resolve(
    "/tmp/paopao/workspaces/ws_test/sessions/session_1/scratchpad/output.txt"
  );
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot,
    allowedRoots: [path.dirname(sessionScratchFile)],
    toolCall: {
      id: "tool_1",
      type: "function",
      function: {
        name: "Read",
        arguments: JSON.stringify({ file_path: sessionScratchFile })
      }
    },
    assistantText: "Inspecting scratch output",
    finishReason: "tool_calls",
    turnLabel: "provider",
    trace
  });

  assert.equal(decision.plan?.toolName, "Read");
  assert.equal((decision.plan?.input as { file_path: string }).file_path, sessionScratchFile);
});

test("buildQueryTurnDecisionFromToolCall recovers invalid tool argument JSON", () => {
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot,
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
  });

  assert.equal(decision.plan, null);
  assert.equal(decision.toolCallRecoveries?.length, 1);
  assert.equal(decision.toolCallRecoveries?.[0]?.errorCode, "invalid_tool_arguments");
});

test("buildQueryTurnDecisionFromToolCall recovers truncated tool arguments when finish_reason is length", () => {
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot,
    toolCall: {
      id: "tool_1",
      type: "function",
      function: {
        name: "Read",
        arguments: '{"file_path":"/tmp/workspace/src/index.ts"'
      }
    },
    assistantText: "Using Read",
    finishReason: "length",
    turnLabel: "provider",
    trace
  });

  assert.equal(decision.plan, null);
  assert.equal(decision.toolCallRecoveries?.length, 1);
  assert.equal(decision.toolCallRecoveries?.[0]?.toolName, "Read");
  assert.equal(decision.toolCallRecoveries?.[0]?.errorCode, "incomplete_tool_arguments");
  assert.equal(decision.trace.response.toolCallRecoveries?.length, 1);
});

test("buildQueryTurnDecisionFromToolCall falls back to parsing textual tool-call markup", () => {
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot,
    toolCall: undefined,
    assistantText: [
      'Calling Read: inspect the file.',
      '<tool_call>',
      '<arg_key>Read<arg_key><arg_key>file_path</arg_key><arg_value>',
      targetFile,
      "</arg_value>",
      "</tool_call>"
    ].join(""),
    finishReason: "stop",
    turnLabel: "provider",
    trace
  });

  assert.equal(decision.plan, null);
  assert.equal(decision.assistantText, null);
  assert.deepEqual(decision.blocks, []);
});

test("buildQueryTurnDecisionFromToolCall ignores truncated Calling Read text", () => {
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot,
    toolCall: undefined,
    assistantText: "Calling Read: src/index.ts</arg_value>",
    finishReason: "stop",
    turnLabel: "provider",
    trace
  });

  assert.equal(decision.plan, null);
  assert.equal(decision.assistantText, null);
  assert.deepEqual(decision.blocks, []);
});

test("buildQueryTurnDecisionFromToolCalls drops simulated textual tool call blocks", () => {
  const decision = buildQueryTurnDecisionFromToolCalls({
    workspaceRoot,
    toolCalls: [],
    assistantText: [
      "Calling Read: inspect the file.",
      "<tool_call>",
      "<arg_key>Read<arg_key><arg_key>file_path</arg_key><arg_value>",
      targetFile,
      "</arg_value>",
      "</tool_call>"
    ].join(""),
    finishReason: "stop",
    turnLabel: "provider",
    trace,
    blocks: [
      {
        type: "text",
        text: [
          "Calling Read: inspect the file.",
          "<tool_call>",
          "<arg_key>Read<arg_key><arg_key>file_path</arg_key><arg_value>",
          targetFile,
          "</arg_value>",
          "</tool_call>"
        ].join("")
      }
    ]
  });

  assert.equal(decision.assistantText, null);
  assert.deepEqual(decision.blocks, []);
});

test("buildQueryTurnDecisionFromToolCalls preserves multiple tool calls in order", () => {
  const decision = buildQueryTurnDecisionFromToolCalls({
    workspaceRoot,
    toolCalls: [
      {
        id: "tool_1",
        type: "function",
        function: {
          name: "Read",
          arguments: JSON.stringify({ file_path: targetFile })
        }
      },
      {
        id: "tool_2",
        type: "function",
        function: {
          name: "Glob",
          arguments: JSON.stringify({ pattern: "src/*.ts" })
        }
      }
    ],
    assistantText: "Inspecting the target file, then listing matching sources.",
    finishReason: "tool_calls",
    turnLabel: "provider",
    trace
  });

  assert.equal(decision.plan?.toolName, "Read");
  assert.deepEqual(
    decision.plans?.map((plan) => plan.toolName),
    ["Read", "Glob"]
  );
  assert.deepEqual(
    decision.toolCalls?.map((toolCall) => toolCall.id),
    ["tool_1", "tool_2"]
  );
  assert.deepEqual(
    decision.blocks?.map((block) => block.type),
    ["text", "tool_call", "tool_call"]
  );
});

test("buildQueryTurnDecisionFromToolCalls keeps valid plans and recovers only the truncated tail tool call", () => {
  const decision = buildQueryTurnDecisionFromToolCalls({
    workspaceRoot,
    toolCalls: [
      {
        id: "tool_1",
        type: "function",
        function: {
          name: "Read",
          arguments: JSON.stringify({ file_path: targetFile })
        }
      },
      {
        id: "tool_2",
        type: "function",
        function: {
          name: "Glob",
          arguments: '{"pattern":"src/*.ts"'
        }
      }
    ],
    assistantText: "Inspecting the file, then listing matches.",
    finishReason: "length",
    turnLabel: "provider",
    trace
  });

  assert.deepEqual(
    decision.plans?.map((plan) => plan.toolName),
    ["Read"]
  );
  assert.equal(decision.toolCallRecoveries?.length, 1);
  assert.equal(decision.toolCallRecoveries?.[0]?.toolName, "Glob");
  assert.equal(decision.toolCallRecoveries?.[0]?.toolCallIndex, 1);
});

test("buildQueryTurnDecisionFromToolCall recovers unsupported tools", () => {
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot,
    toolCall: {
      id: "tool_unsupported",
      type: "function",
      function: {
        name: "MadeUpTool",
        arguments: "{}"
      }
    },
    assistantText: "Trying a tool that does not exist.",
    finishReason: "tool_calls",
    turnLabel: "provider",
    trace
  });

  assert.equal(decision.plan, null);
  assert.equal(decision.toolCallRecoveries?.length, 1);
  assert.equal(decision.toolCallRecoveries?.[0]?.errorCode, "unsupported_tool");
});

test("buildQueryTurnDecisionFromToolCall recovers normalization failures", () => {
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot,
    toolCall: {
      id: "tool_invalid_path",
      type: "function",
      function: {
        name: "Read",
        arguments: JSON.stringify({ file_path: path.resolve("/tmp/outside.txt") })
      }
    },
    assistantText: "Reading an out-of-workspace file.",
    finishReason: "tool_calls",
    turnLabel: "provider",
    trace
  });

  assert.equal(decision.plan, null);
  assert.equal(decision.toolCallRecoveries?.length, 1);
  assert.equal(
    decision.toolCallRecoveries?.[0]?.errorCode,
    "tool_argument_normalization_failed"
  );
});

test("buildQueryTurnDecisionFromToolCalls removes Calling narration when structured tool calls exist", () => {
  const decision = buildQueryTurnDecisionFromToolCalls({
    workspaceRoot,
    toolCalls: [
      {
        id: "tool_1",
        type: "function",
        function: {
          name: "Read",
          arguments: JSON.stringify({ file_path: targetFile })
        }
      }
    ],
    assistantText: "Calling Read: inspect the file.",
    finishReason: "tool_calls",
    turnLabel: "provider",
    trace,
    blocks: [
      {
        type: "text",
        text: "Calling Read: inspect the file."
      },
      {
        type: "tool_call",
        toolCallIndex: 0,
        toolCallId: "tool_1",
        toolName: "Read",
        argumentsJson: JSON.stringify({ file_path: targetFile })
      }
    ]
  });

  assert.equal(decision.assistantText, null);
  assert.deepEqual(decision.blocks?.map((block) => block.type), ["tool_call"]);
});

test("buildQueryTurnDecisionFromToolCalls normalizes sparse streamed tool call block indexes", () => {
  const sparseToolCalls: Parameters<typeof buildQueryTurnDecisionFromToolCalls>[0]["toolCalls"] = [];
  sparseToolCalls[1] = {
    id: "tool_sparse",
    type: "function",
    function: {
      name: "Read",
      arguments: JSON.stringify({ file_path: targetFile })
    }
  };

  const decision = buildQueryTurnDecisionFromToolCalls({
    workspaceRoot,
    toolCalls: sparseToolCalls,
    assistantText: "Inspecting the file.",
    finishReason: "tool_calls",
    turnLabel: "provider",
    trace,
    blocks: [
      {
        type: "text",
        text: "Inspecting the file."
      },
      {
        type: "tool_call",
        toolCallIndex: 1,
        toolCallId: "tool_sparse",
        toolName: "Read",
        argumentsJson: JSON.stringify({ file_path: targetFile })
      }
    ]
  });

  const toolCallBlock = decision.blocks?.find((block) => block.type === "tool_call");
  assert.equal(toolCallBlock?.type, "tool_call");
  assert.equal(toolCallBlock?.toolCallIndex, 0);
  assert.equal(decision.toolCalls?.[0]?.id, "tool_sparse");
  assert.equal(decision.plans?.[0]?.toolName, "Read");
});
