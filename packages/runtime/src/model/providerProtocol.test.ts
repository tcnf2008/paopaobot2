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
    limit: undefined
  });
});

test("buildQueryTurnDecisionFromToolCall rejects invalid tool argument JSON", () => {
  assert.throws(
    () =>
      buildQueryTurnDecisionFromToolCall({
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
      }),
    /invalid JSON arguments/
  );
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

  assert.equal(decision.plan?.toolName, "Read");
  assert.equal(decision.assistantText, null);
  assert.deepEqual(decision.plan?.input, {
    file_path: targetFile,
    offset: undefined,
    limit: undefined
  });
  assert.deepEqual(
    decision.blocks?.map((block) => block.type),
    ["tool_call"]
  );
});

test("buildQueryTurnDecisionFromToolCall parses truncated Calling Read text", () => {
  const decision = buildQueryTurnDecisionFromToolCall({
    workspaceRoot,
    toolCall: undefined,
    assistantText: "Calling Read: src/index.ts</arg_value>",
    finishReason: "stop",
    turnLabel: "provider",
    trace
  });

  assert.equal(decision.plan?.toolName, "Read");
  assert.equal(decision.assistantText, null);
  assert.equal(decision.plan?.input.file_path, targetFile);
  assert.deepEqual(
    decision.blocks?.map((block) => block.type),
    ["tool_call"]
  );
});

test("buildQueryTurnDecisionFromToolCall resolves display-relative Read paths from cwd", () => {
  const previousCwd = process.cwd();
  const repoWorkspaceRoot = previousCwd;
  const repoTargetFile = path.join(
    repoWorkspaceRoot,
    "packages",
    "runtime",
    "src",
    "tooling",
    "registry.ts"
  );

  try {
    process.chdir(path.join(repoWorkspaceRoot, "apps", "desktop"));
    const decision = buildQueryTurnDecisionFromToolCall({
      workspaceRoot: repoWorkspaceRoot,
      toolCall: undefined,
      assistantText: `Calling Read: ${path.relative(process.cwd(), repoTargetFile)}</arg_value>`,
      finishReason: "stop",
      turnLabel: "provider",
      trace
    });

    assert.equal(decision.plan?.toolName, "Read");
    assert.equal(decision.plan?.input.file_path, repoTargetFile);
  } finally {
    process.chdir(previousCwd);
  }
});

test("buildQueryTurnDecisionFromToolCalls rebuilds streamed raw text blocks into tool call blocks", () => {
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
  assert.deepEqual(
    decision.blocks?.map((block) => block.type),
    ["tool_call"]
  );
  assert.equal(decision.blocks?.[0]?.type, "tool_call");
  if (decision.blocks?.[0]?.type !== "tool_call") {
    throw new Error("Expected tool_call block.");
  }
  assert.equal(decision.blocks[0].toolName, "Read");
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
