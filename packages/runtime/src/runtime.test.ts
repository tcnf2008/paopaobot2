import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createPaopaoRuntime } from "./index.ts";
import { ModelGateway } from "./model/gateway.ts";
import { createToolPlanFromInput } from "./tooling/registry.ts";
import type {
  QueryTurnDecision,
  QueryTurnProviderEvent,
  QueryTurnProviderRequest
} from "./model/types.ts";
import type { QueryProtocolMessage } from "./planning/prompt.ts";
import type { ContextBudgetSettings } from "./session/tokenBudget.ts";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function workspaceIdFromRoot(rootPath: string): string {
  return `ws_${createHash("sha1").update(rootPath).digest("hex").slice(0, 16)}`;
}

function projectDirFromRoot(dataRoot: string, rootPath: string): string {
  const sanitized = path
    .resolve(rootPath)
    .replace(/[\\/]+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^-+/, "");
  return path.join(dataRoot, "projects", sanitized);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000
): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition.");
    }
    await wait(25);
  }
}

function getAssistantText(messages: QueryProtocolMessage[]): string {
  return messages
    .filter((message) => message.role === "assistant" && typeof message.content === "string")
    .map((message) => message.content)
    .join("\n");
}

function hasToolCall(messages: QueryProtocolMessage[], toolName: string): boolean {
  return messages.some(
    (message) =>
      message.role === "assistant" &&
      Array.isArray(message.tool_calls) &&
      message.tool_calls.some((toolCall) => toolCall.function.name === toolName)
  );
}

class ScriptedGateway extends ModelGateway {
  constructor(
    private readonly responder: (
      input: QueryTurnProviderRequest
    ) => Promise<QueryTurnDecision> | QueryTurnDecision,
    private readonly options?: {
      textResponder?: (input: {
        workspaceRoot: string;
        messages: QueryProtocolMessage[];
        maxOutputTokens?: number;
      }) => Promise<string | null> | string | null;
      contextBudget?: Partial<ContextBudgetSettings>;
    }
  ) {
    super({ contextBudget: options?.contextBudget });
  }

  override get hasQueryTurn(): boolean {
    return true;
  }

  override async runQueryTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision> {
    return await this.responder(input);
  }

  override async generateText(input: {
    workspaceRoot: string;
    messages: QueryProtocolMessage[];
    maxOutputTokens?: number;
  }): Promise<string | null> {
    if (!this.options?.textResponder) {
      return null;
    }

    return await this.options.textResponder(input);
  }
}

class ScriptedStreamGateway extends ModelGateway {
  constructor(
    private readonly responder: (
      input: QueryTurnProviderRequest
    ) => AsyncGenerator<QueryTurnProviderEvent, void, void>
  ) {
    super({});
  }

  override get hasQueryTurn(): boolean {
    return true;
  }

  override async *streamQueryTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    yield* this.responder(input);
  }
}

test("gateway streamQueryTurn falls back to the final decision path for scripted gateways", async () => {
  const gateway = new ScriptedGateway(async () => ({
    plan: null,
    turnLabel: "scripted",
    finishReason: "stop",
    assistantText: "Scripted decision.",
    toolCallId: null,
    trace: {
      request: {} as any,
      response: {
        finishReason: "stop",
        assistantText: "Scripted decision.",
        selectedToolName: null,
        selectedArgumentsJson: null,
        streamed: false
      }
    }
  }));

  const events: string[] = [];
  for await (const event of gateway.streamQueryTurn({
    workspaceRoot: path.resolve("/tmp/scripted"),
    prompt: {
      iterationNo: 1,
      systemPrompt: "system",
      availableToolNames: [],
      toolDefinitionsJson: "[]",
      transcriptDebugText: "1. user",
      queryMessages: [],
      compacted: false,
      tools: []
    }
  })) {
    events.push(event.type);
    if (event.type === "decision") {
      assert.equal(event.decision.assistantText, "Scripted decision.");
    }
  }

  assert.deepEqual(events, ["decision"]);
});

test("query loop stops consuming the current turn after tool_call_completed", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "stream-cutoff.txt");
  let consumedPastBoundary = false;

  const gateway = new ScriptedStreamGateway(async function* (input) {
    if (!hasToolCall(input.prompt.queryMessages, "Write")) {
      const writePlan = createToolPlanFromInput(
        "Write",
        {
          file_path: targetFile,
          content: "cut over at boundary"
        },
        { workspaceRoot }
      );

      yield {
        type: "tool_call_completed",
        toolCallIndex: 0,
        decision: {
          plan: writePlan,
          plans: [writePlan],
          turnLabel: "stream-boundary",
          finishReason: "tool_calls",
          assistantText: "Writing the file now.",
          toolCallId: "tool_stream_boundary",
          toolCalls: [
            {
              id: "tool_stream_boundary",
              name: "Write",
              argumentsJson: JSON.stringify({
                file_path: targetFile,
                content: "cut over at boundary"
              })
            }
          ],
          blocks: [
            {
              type: "text",
              text: "Writing the file now."
            },
            {
              type: "tool_call",
              toolCallIndex: 0,
              toolCallId: "tool_stream_boundary",
              toolName: "Write",
              argumentsJson: JSON.stringify({
                file_path: targetFile,
                content: "cut over at boundary"
              })
            }
          ],
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Writing the file now.",
              selectedToolName: "Write",
              selectedArgumentsJson: "{}",
              streamed: true
            }
          }
        }
      };

      consumedPastBoundary = true;
      yield {
        type: "decision",
        decision: {
          plan: null,
          turnLabel: "should-not-be-consumed",
          finishReason: "stop",
          assistantText: "This should never be consumed in the same turn.",
          toolCallId: null,
          trace: {
            request: {} as any,
            response: {
              finishReason: "stop",
              assistantText: "This should never be consumed in the same turn.",
              selectedToolName: null,
              selectedArgumentsJson: null,
              streamed: true
            }
          }
        }
      };
      return;
    }

    yield {
      type: "decision",
      decision: {
        plan: null,
        turnLabel: "after-boundary",
        finishReason: "stop",
        assistantText: "Boundary execution completed.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Boundary execution completed.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: true
          }
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Write the file via a boundary-complete tool call."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  assert.equal(fs.readFileSync(targetFile, "utf8"), "cut over at boundary");
  assert.equal(consumedPastBoundary, false);
  assert.match(selected.messages.at(-1)?.contentText ?? "", /Boundary execution completed/);
});

test("runtime executes Write/Edit/Glob in transcript order", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "notes.txt");
  const gateway = new ScriptedGateway((input) => {
    const assistantText = getAssistantText(input.prompt.queryMessages);
    const toolMessages = input.prompt.queryMessages.filter((message) => message.role === "tool");

    if (toolMessages.length === 0) {
      return {
        plan: createToolPlanFromInput(
          "Write",
          {
            file_path: targetFile,
            content: "hello"
          },
          { workspaceRoot }
        ),
        turnLabel: "write",
        finishReason: "tool_calls",
        assistantText: "Writing the file first.",
        toolCallId: "tool_write",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Writing the file first.",
            selectedToolName: "Write",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    if (hasToolCall(input.prompt.queryMessages, "Write") && !hasToolCall(input.prompt.queryMessages, "Read")) {
      return {
        plan: createToolPlanFromInput(
          "Read",
          {
            file_path: targetFile
          },
          { workspaceRoot }
        ),
        turnLabel: "read",
        finishReason: "tool_calls",
        assistantText: "Reading the file before editing.",
        toolCallId: "tool_read",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Reading the file before editing.",
            selectedToolName: "Read",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    if (hasToolCall(input.prompt.queryMessages, "Read") && !hasToolCall(input.prompt.queryMessages, "Edit")) {
      return {
        plan: createToolPlanFromInput(
          "Edit",
          {
            file_path: targetFile,
            old_string: "hello",
            new_string: "hello world"
          },
          { workspaceRoot }
        ),
        turnLabel: "edit",
        finishReason: "tool_calls",
        assistantText: "Refining the file contents.",
        toolCallId: "tool_edit",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Refining the file contents.",
            selectedToolName: "Edit",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    if (hasToolCall(input.prompt.queryMessages, "Edit") && !hasToolCall(input.prompt.queryMessages, "Glob")) {
      return {
        plan: createToolPlanFromInput(
          "Glob",
          {
            pattern: "*.txt"
          },
          { workspaceRoot }
        ),
        turnLabel: "glob",
        finishReason: "tool_calls",
        assistantText: "Listing matching files.",
        toolCallId: "tool_glob",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Listing matching files.",
            selectedToolName: "Glob",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "final",
      finishReason: "stop",
      assistantText: "Done. The file now says hello world and the workspace contains notes.txt.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Done. The file now says hello world and the workspace contains notes.txt.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Create a note file and inspect it."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  assert.equal(fs.readFileSync(targetFile, "utf8"), "hello world");
  assert.deepEqual(
    selected.messages.map((message) => `${message.role}:${message.kind}`),
    [
      "user:text",
      "assistant:tool_use",
      "tool:tool_result",
      "assistant:tool_use",
      "tool:tool_result",
      "assistant:tool_use",
      "tool:tool_result",
      "assistant:tool_use",
      "tool:tool_result",
      "assistant:text"
    ]
  );
});

test("runtime executes multiple tool calls from a single model turn in order", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "batched.txt");
  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Write")) {
      const writePlan = createToolPlanFromInput(
        "Write",
        {
          file_path: targetFile,
          content: "hello from batched tools"
        },
        { workspaceRoot }
      );
      const readPlan = createToolPlanFromInput(
        "Read",
        {
          file_path: targetFile
        },
        { workspaceRoot }
      );

      return {
        plan: writePlan,
        plans: [writePlan, readPlan],
        turnLabel: "batched-tools",
        finishReason: "tool_calls",
        assistantText: "Creating the file, then verifying its contents.",
        toolCallId: "tool_write_batched",
        toolCalls: [
          {
            id: "tool_write_batched",
            name: "Write",
            argumentsJson: JSON.stringify({
              file_path: targetFile,
              content: "hello from batched tools"
            })
          },
          {
            id: "tool_read_batched",
            name: "Read",
            argumentsJson: JSON.stringify({
              file_path: targetFile
            })
          }
        ],
        blocks: [
          {
            type: "text",
            text: "Creating the file first."
          },
          {
            type: "tool_call",
            toolCallIndex: 0,
            toolCallId: "tool_write_batched",
            toolName: "Write",
            argumentsJson: JSON.stringify({
              file_path: targetFile,
              content: "hello from batched tools"
            })
          },
          {
            type: "text",
            text: "Then verifying its contents."
          },
          {
            type: "tool_call",
            toolCallIndex: 1,
            toolCallId: "tool_read_batched",
            toolName: "Read",
            argumentsJson: JSON.stringify({
              file_path: targetFile
            })
          }
        ],
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Creating the file, then verifying its contents.",
            selectedToolName: "Write",
            selectedArgumentsJson: "{}",
            toolCalls: [
              {
                id: "tool_write_batched",
                name: "Write",
                argumentsJson: JSON.stringify({
                  file_path: targetFile,
                  content: "hello from batched tools"
                })
              },
              {
                id: "tool_read_batched",
                name: "Read",
                argumentsJson: JSON.stringify({
                  file_path: targetFile
                })
              }
            ],
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "batched-final",
      finishReason: "stop",
      assistantText: "Both tool calls completed in sequence.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Both tool calls completed in sequence.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Create and verify a file in one turn."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  assert.equal(fs.readFileSync(targetFile, "utf8"), "hello from batched tools");
  assert.deepEqual(
    selected.messages.map((message) => `${message.role}:${message.kind}`),
    [
      "user:text",
      "assistant:text",
      "assistant:tool_use",
      "assistant:text",
      "assistant:tool_use",
      "tool:tool_result",
      "tool:tool_result",
      "assistant:text"
    ]
  );
  assert.equal(selected.messages[1]?.contentText, "Creating the file first.");
  assert.equal(selected.messages[3]?.contentText, "Then verifying its contents.");
  const readResult = selected.messages.find(
    (message) =>
      message.role === "tool" &&
      message.kind === "tool_result" &&
      message.contentJson?.toolName === "Read"
  );
  assert.match(readResult?.contentText ?? "", /hello from batched tools/);
});

test("runtime extracts durable memories and injects them on later turns", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "memory-note.txt");
  let sawDurableMemoryNote = false;

  const gateway = new ScriptedGateway(
    (input) => {
      const isRecallTurn = input.prompt.queryMessages.some(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content.includes("Recall the durable memory policy")
      );
      if (isRecallTurn) {
        sawDurableMemoryNote = input.prompt.queryMessages.some(
          (message) =>
            message.role === "system" &&
            typeof message.content === "string" &&
            message.content.includes("Relevant durable memories") &&
            message.content.includes("Prefer durable markdown memory")
        );
        return {
          plan: null,
          turnLabel: "memory-recall-final",
          finishReason: "stop",
          assistantText: "I used the durable memory policy.",
          toolCallId: null,
          trace: {
            request: {} as any,
            response: {
              finishReason: "stop",
              assistantText: "I used the durable memory policy.",
              selectedToolName: null,
              selectedArgumentsJson: null,
              streamed: false
            }
          }
        };
      }

      if (!hasToolCall(input.prompt.queryMessages, "Write")) {
        return {
          plan: createToolPlanFromInput(
            "Write",
            {
              file_path: targetFile,
              content: "extract durable memory"
            },
            { workspaceRoot }
          ),
          turnLabel: "write-before-memory-extraction",
          finishReason: "tool_calls",
          assistantText: "Writing a note before memory extraction.",
          toolCallId: "tool_write_memory_seed",
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Writing a note before memory extraction.",
              selectedToolName: "Write",
              selectedArgumentsJson: "{}",
              streamed: false
            }
          }
        };
      }

      return {
        plan: null,
        turnLabel: "memory-seed-final",
        finishReason: "stop",
        assistantText: "Seed turn complete.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Seed turn complete.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    },
    {
      textResponder: (input) =>
        input.messages.some(
          (message) =>
            message.role === "system" &&
            typeof message.content === "string" &&
            message.content.includes("You extract durable memories")
        )
          ? JSON.stringify({
              proposals: [
                {
                  action: "create",
                  type: "project",
                  slug: "durable-memory-policy",
                  title: "Durable Memory Policy",
                  description: "How paopao should store stable project memory.",
                  content: "Prefer durable markdown memory for stable project conventions.",
                  reason: "The user provided a reusable project memory convention."
                }
              ]
            })
          : null
    }
  );

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Create a note. Stable policy: prefer durable markdown memory for project conventions."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const memoryPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    "memory",
    "durable-memory-policy.md"
  );
  await waitFor(() => fs.existsSync(memoryPath));
  assert.match(fs.readFileSync(memoryPath, "utf8"), /Prefer durable markdown memory/);
  assert.match(
    fs.readFileSync(path.join(projectDirFromRoot(dataRoot, workspaceRoot), "memory", "MEMORY.md"), "utf8"),
    /\[Durable Memory Policy\]\(durable-memory-policy\.md\)/
  );

  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Recall the durable memory policy before answering."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle" && /durable memory policy/i.test(selected.messages.at(-1)?.contentText ?? "");
  });
  assert.equal(sawDurableMemoryNote, true);
});

test("runtime exposes durable memory read, search, and write tools", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  let sawAgentMemoryNote = false;
  const gateway = new ScriptedGateway(
    (input) => {
      const isAgentRecallTurn = input.prompt.queryMessages.some(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content.includes("Recall the agent memory workflow")
      );
      if (isAgentRecallTurn) {
        sawAgentMemoryNote = input.prompt.queryMessages.some(
          (message) =>
            message.role === "system" &&
            typeof message.content === "string" &&
            message.content.includes("Relevant durable memories") &&
            message.content.includes("agent:primary") &&
            message.content.includes("Memory tools write and read durable markdown topics")
        );
        return {
          plan: null,
          turnLabel: "agent-memory-recall-final",
          finishReason: "stop",
          assistantText: "Agent memory recall completed.",
          toolCallId: null,
          trace: {
            request: {} as any,
            response: {
              finishReason: "stop",
              assistantText: "Agent memory recall completed.",
              selectedToolName: null,
              selectedArgumentsJson: null,
              streamed: false
            }
          }
        };
      }

      if (!hasToolCall(input.prompt.queryMessages, "MemoryWrite")) {
        return {
          plan: createToolPlanFromInput(
            "MemoryWrite",
            {
              slug: "memory-tool-workflow",
              title: "Memory Tool Workflow",
              description: "Durable memory tools can write markdown topics.",
              content: "Memory tools write and read durable markdown topics.",
              type: "project",
              scope: "agent"
            },
            { workspaceRoot }
          ),
          turnLabel: "memory-write",
          finishReason: "tool_calls",
          assistantText: "Writing durable memory.",
          toolCallId: "tool_memory_write",
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Writing durable memory.",
              selectedToolName: "MemoryWrite",
              selectedArgumentsJson: "{}",
              streamed: false
            }
          }
        };
      }

      if (!hasToolCall(input.prompt.queryMessages, "MemorySearch")) {
        return {
          plan: createToolPlanFromInput(
            "MemorySearch",
            {
              query: "durable markdown topics",
              limit: 3,
              scope: "agent"
            },
            { workspaceRoot }
          ),
          turnLabel: "memory-search",
          finishReason: "tool_calls",
          assistantText: "Searching durable memory.",
          toolCallId: "tool_memory_search",
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Searching durable memory.",
              selectedToolName: "MemorySearch",
              selectedArgumentsJson: "{}",
              streamed: false
            }
          }
        };
      }

      if (!hasToolCall(input.prompt.queryMessages, "MemoryRead")) {
        return {
          plan: createToolPlanFromInput(
            "MemoryRead",
            {
              slug: "memory-tool-workflow",
              scope: "agent"
            },
            { workspaceRoot }
          ),
          turnLabel: "memory-read",
          finishReason: "tool_calls",
          assistantText: "Reading durable memory.",
          toolCallId: "tool_memory_read",
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Reading durable memory.",
              selectedToolName: "MemoryRead",
              selectedArgumentsJson: "{}",
              streamed: false
            }
          }
        };
      }

      return {
        plan: null,
        turnLabel: "memory-tools-final",
        finishReason: "stop",
        assistantText: "Memory tools completed.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Memory tools completed.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    },
    {
      textResponder: () => null
    }
  );

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Exercise durable memory tools."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const memoryPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    "agent-memory",
    "primary",
    "memory-tool-workflow.md"
  );
  assert.match(fs.readFileSync(memoryPath, "utf8"), /Memory tools write and read durable markdown topics/);

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const memoryToolResults = selected.messages.filter(
    (message) =>
      message.role === "tool" &&
      message.kind === "tool_result" &&
      ["MemoryWrite", "MemorySearch", "MemoryRead"].includes(String(message.contentJson?.toolName))
  );
  assert.equal(memoryToolResults.length, 3);
  assert.match(memoryToolResults.at(-1)?.contentText ?? "", /Memory tools write and read durable markdown topics/);

  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Recall the agent memory workflow before answering."
  });

  await waitFor(async () => {
    const nextSelected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return nextSelected.session.status === "idle" &&
      /Agent memory recall completed/.test(nextSelected.messages.at(-1)?.contentText ?? "");
  });
  assert.equal(sawAgentMemoryNote, true);
});

test("runtime closes skipped tool calls after an earlier block-native tool failure", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "needs-read.txt");
  fs.writeFileSync(targetFile, "hello", "utf8");

  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Edit")) {
      const editPlan = createToolPlanFromInput(
        "Edit",
        {
          file_path: targetFile,
          old_string: "hello",
          new_string: "hello world"
        },
        { workspaceRoot }
      );
      const globPlan = createToolPlanFromInput(
        "Glob",
        {
          pattern: "*.txt"
        },
        { workspaceRoot }
      );

      return {
        plan: editPlan,
        plans: [editPlan, globPlan],
        turnLabel: "block-native-failure",
        finishReason: "tool_calls",
        assistantText: "Trying an edit first, then listing files.",
        toolCallId: "tool_edit_block_native",
        toolCalls: [
          {
            id: "tool_edit_block_native",
            name: "Edit",
            argumentsJson: JSON.stringify({
              file_path: targetFile,
              old_string: "hello",
              new_string: "hello world"
            })
          },
          {
            id: "tool_glob_block_native",
            name: "Glob",
            argumentsJson: JSON.stringify({
              pattern: "*.txt"
            })
          }
        ],
        blocks: [
          {
            type: "text",
            text: "Trying the edit first."
          },
          {
            type: "tool_call",
            toolCallIndex: 0,
            toolCallId: "tool_edit_block_native",
            toolName: "Edit",
            argumentsJson: JSON.stringify({
              file_path: targetFile,
              old_string: "hello",
              new_string: "hello world"
            })
          },
          {
            type: "text",
            text: "Then listing text files."
          },
          {
            type: "tool_call",
            toolCallIndex: 1,
            toolCallId: "tool_glob_block_native",
            toolName: "Glob",
            argumentsJson: JSON.stringify({
              pattern: "*.txt"
            })
          }
        ],
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Trying an edit first, then listing files.",
            selectedToolName: "Edit",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "block-native-failure-final",
      finishReason: "stop",
      assistantText: "The edit failed before the follow-up glob could run.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "The edit failed before the follow-up glob could run.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Try the edit, then list files."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  assert.deepEqual(
    selected.messages.map((message) => `${message.role}:${message.kind}`),
    [
      "user:text",
      "assistant:text",
      "assistant:tool_use",
      "assistant:text",
      "assistant:tool_use",
      "tool:error",
      "tool:tool_result",
      "assistant:text"
    ]
  );
  assert.equal(selected.messages[6]?.contentJson?.skipped, true);
  assert.equal(selected.messages[6]?.contentJson?.toolCallId, "tool_glob_block_native");
  assert.match(selected.messages[6]?.contentText ?? "", /Skipped Glob/);
});

test("Edit fails when the file has not been fully read in the session", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "notes.txt");
  fs.writeFileSync(targetFile, "hello", "utf8");

  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Edit")) {
      return {
        plan: createToolPlanFromInput(
          "Edit",
          {
            file_path: targetFile,
            old_string: "hello",
            new_string: "hello world"
          },
          { workspaceRoot }
        ),
        turnLabel: "edit-without-read",
        finishReason: "tool_calls",
        assistantText: "Trying to edit without reading first.",
        toolCallId: "tool_edit_without_read",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Trying to edit without reading first.",
            selectedToolName: "Edit",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "after-error",
      finishReason: "stop",
      assistantText: "I need to read the file fully before editing.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "I need to read the file fully before editing.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Edit the file without reading it."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const toolError = selected.messages.find((message) => message.role === "tool" && message.kind === "error");
  assert.ok(toolError);
  assert.equal(toolError?.contentJson?.code, "file_not_read");
  assert.match(toolError?.contentText ?? "", /fully read/);
});

test("Edit rejects partial Read previews as edit preconditions", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "notes.txt");
  fs.writeFileSync(targetFile, "line 1\nline 2\nline 3", "utf8");

  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Read")) {
      return {
        plan: createToolPlanFromInput(
          "Read",
          {
            file_path: targetFile,
            offset: 1,
            limit: 1
          },
          { workspaceRoot }
        ),
        turnLabel: "partial-read-first",
        finishReason: "tool_calls",
        assistantText: "Previewing one line first.",
        toolCallId: "tool_partial_read",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Previewing one line first.",
            selectedToolName: "Read",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    if (!hasToolCall(input.prompt.queryMessages, "Edit")) {
      return {
        plan: createToolPlanFromInput(
          "Edit",
          {
            file_path: targetFile,
            old_string: "line 2",
            new_string: "line two"
          },
          { workspaceRoot }
        ),
        turnLabel: "edit-after-partial-read",
        finishReason: "tool_calls",
        assistantText: "Editing after a preview read.",
        toolCallId: "tool_edit_after_partial_read",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Editing after a preview read.",
            selectedToolName: "Edit",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "after-partial-read-error",
      finishReason: "stop",
      assistantText: "A partial preview is not enough. I need a full read before editing.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "A partial preview is not enough. I need a full read before editing.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Preview then edit the file."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const readResult = selected.messages.find(
    (message) =>
      message.role === "tool" &&
      message.kind === "tool_result" &&
      message.contentJson?.toolName === "Read"
  );
  assert.ok(readResult);
  const readPayload = readResult.contentJson as
    | {
        llmContent?: {
          file?: {
            read_mode?: string;
            is_full_file?: boolean;
          };
        };
      }
    | null
    | undefined;
  assert.equal(readPayload?.llmContent?.file?.read_mode, "partial_preview");
  assert.equal(readPayload?.llmContent?.file?.is_full_file, false);

  const toolError = selected.messages.find((message) => message.role === "tool" && message.kind === "error");
  assert.ok(toolError);
  assert.equal(toolError?.contentJson?.code, "file_not_read");
});

test("Edit fails when the file changed after it was read", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "notes.txt");
  fs.writeFileSync(targetFile, "hello", "utf8");

  let mutated = false;
  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Read")) {
      return {
        plan: createToolPlanFromInput("Read", { file_path: targetFile }, { workspaceRoot }),
        turnLabel: "read-first",
        finishReason: "tool_calls",
        assistantText: "Reading the file first.",
        toolCallId: "tool_read_before_stale",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Reading the file first.",
            selectedToolName: "Read",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    if (!hasToolCall(input.prompt.queryMessages, "Edit")) {
      if (!mutated) {
        fs.writeFileSync(targetFile, "hello from outside", "utf8");
        mutated = true;
      }

      return {
        plan: createToolPlanFromInput(
          "Edit",
          {
            file_path: targetFile,
            old_string: "hello",
            new_string: "hello world"
          },
          { workspaceRoot }
        ),
        turnLabel: "stale-edit",
        finishReason: "tool_calls",
        assistantText: "Trying to edit after the file changed.",
        toolCallId: "tool_stale_edit",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Trying to edit after the file changed.",
            selectedToolName: "Edit",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "stale-final",
      finishReason: "stop",
      assistantText: "The file changed after it was read, so it needs to be read again.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "The file changed after it was read, so it needs to be read again.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Edit after an external modification."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const toolError = selected.messages.find((message) => message.role === "tool" && message.kind === "error");
  assert.ok(toolError);
  assert.equal(toolError?.contentJson?.code, "file_modified_since_read");
});

test("Edit returns match metadata and classifies multiple matches", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "notes.txt");
  fs.writeFileSync(targetFile, "hello\nhello\n", "utf8");

  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Read")) {
      return {
        plan: createToolPlanFromInput("Read", { file_path: targetFile }, { workspaceRoot }),
        turnLabel: "read-multi",
        finishReason: "tool_calls",
        assistantText: "Reading the file first.",
        toolCallId: "tool_read_multi",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Reading the file first.",
            selectedToolName: "Read",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    if (!hasToolCall(input.prompt.queryMessages, "Edit")) {
      return {
        plan: createToolPlanFromInput(
          "Edit",
          {
            file_path: targetFile,
            old_string: "hello",
            new_string: "hi"
          },
          { workspaceRoot }
        ),
        turnLabel: "edit-multi",
        finishReason: "tool_calls",
        assistantText: "Trying an ambiguous edit.",
        toolCallId: "tool_edit_multi",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Trying an ambiguous edit.",
            selectedToolName: "Edit",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "multi-final",
      finishReason: "stop",
      assistantText: "There are multiple matches, so the edit needs more context.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "There are multiple matches, so the edit needs more context.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Try an ambiguous edit."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const toolError = selected.messages.find((message) => message.role === "tool" && message.kind === "error");
  assert.ok(toolError);
  const errorPayload = toolError.contentJson as
    | {
        code?: string;
        llmContent?: {
          match_count?: number;
          actual_matched_string?: string;
        };
      }
    | null
    | undefined;
  assert.equal(errorPayload?.code, "multiple_matches");
  assert.equal(errorPayload?.llmContent?.match_count, 2);
  assert.equal(errorPayload?.llmContent?.actual_matched_string, "hello");
});

test("runtime repairs unpaired tool results before resuming a session", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const workspaceId = workspaceIdFromRoot(workspaceRoot);
  const sessionId = "session_resume_pairing";
  const workspaceDir = path.join(dataRoot, "workspaces", workspaceId);
  fs.mkdirSync(path.join(workspaceDir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, "transcripts"), { recursive: true });

  const session = {
    id: sessionId,
    workspaceId,
    title: "Resume Pairing",
    kind: "primary",
    status: "retrying",
    parentSessionId: null,
    taskId: null,
    latestUserPrompt: "Continue after recovery.",
    latestToolCallId: "orphan_tool_call",
    latestToolName: "Write",
    lastMessageAt: "2025-01-01T00:00:01.000Z",
    messageCount: 2,
    compactedMessageCount: 0,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:01.000Z"
  };

  fs.writeFileSync(
    path.join(workspaceDir, "workspace.json"),
    JSON.stringify({
      workspace: {
        id: workspaceId,
        name: path.basename(workspaceRoot),
        rootPath: workspaceRoot,
        lastOpenedAt: "2025-01-01T00:00:00.000Z"
      },
      currentSessionId: sessionId,
      sessionIds: [sessionId]
    })
  );
  fs.writeFileSync(path.join(workspaceDir, "sessions", `${sessionId}.json`), JSON.stringify(session, null, 2));
  fs.writeFileSync(
    path.join(workspaceDir, "transcripts", `${sessionId}.jsonl`),
    [
      JSON.stringify({
        id: "msg1",
        sessionId,
        sequenceNo: 1,
        role: "user",
        kind: "text",
        contentText: "Continue after recovery.",
        contentJson: null,
        createdAt: "2025-01-01T00:00:00.000Z"
      }),
      JSON.stringify({
        id: "msg2",
        sessionId,
        sequenceNo: 2,
        role: "assistant",
        kind: "tool_use",
        contentText: "Calling Write: recover.txt",
        contentJson: {
          toolCallId: "orphan_tool_call",
          toolName: "Write",
          input: {
            file_path: path.join(workspaceRoot, "recover.txt"),
            content: "orphan"
          }
        },
        createdAt: "2025-01-01T00:00:01.000Z"
      })
    ].join("\n") + "\n"
  );

  const gateway = new ScriptedGateway(() => ({
    plan: null,
    turnLabel: "recovered",
    finishReason: "stop",
    assistantText: "Recovered from the missing tool result and resumed the session.",
    toolCallId: null,
    trace: {
      request: {} as any,
      response: {
        finishReason: "stop",
        assistantText: "Recovered from the missing tool result and resumed the session.",
        selectedToolName: null,
        selectedArgumentsJson: null,
        streamed: false
      }
    }
  }));

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId
  });
  assert.equal(selected.messages[2]?.role, "tool");
  assert.equal(selected.messages[2]?.kind, "error");
  assert.match(selected.messages[2]?.contentText ?? "", /Recovered missing tool result/);
  assert.match(selected.messages.at(-1)?.contentText ?? "", /resumed the session/);
  assert.equal(selected.messages[0]?.parentMessageId, null);
  assert.equal(selected.messages[1]?.parentMessageId, "msg1");
});

test("runtime restores a session directly from transcript when session sidecar is missing", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const sessionId = "session_transcript_only";
  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, `${sessionId}-session.jsonl`),
    [
      JSON.stringify({
        id: "msg1",
        sessionId,
        sequenceNo: 1,
        role: "user",
        kind: "text",
        promptId: "prompt_resume",
        contentText: "Resume directly from transcript.",
        contentJson: null,
        createdAt: "2025-01-01T00:00:00.000Z"
      })
    ].join("\n") + "\n"
  );

  const gateway = new ScriptedGateway(() => ({
    plan: null,
    turnLabel: "restored",
    finishReason: "stop",
    assistantText: "Transcript-first resume completed.",
    toolCallId: null,
    trace: {
      request: {} as any,
      response: {
        finishReason: "stop",
        assistantText: "Transcript-first resume completed.",
        selectedToolName: null,
        selectedArgumentsJson: null,
        streamed: false
      }
    }
  }));

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  assert.equal(opened.currentSession.id, sessionId);
  assert.equal(opened.currentSession.latestUserPrompt, "Resume directly from transcript.");
  assert.equal(opened.currentSession.latestPromptId, "prompt_resume");
  assert.equal(opened.currentSession.status, "resuming");

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId
  });
  assert.match(selected.messages.at(-1)?.contentText ?? "", /Transcript-first resume completed/);
});

test("runtime prefers transcript-derived recovery metadata over stale session sidecar", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const sessionId = "session_stale_sidecar";
  const workspaceId = workspaceIdFromRoot(workspaceRoot);
  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  const sessionDir = path.join(projectDir, sessionId, "other");
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, "session.json"),
    JSON.stringify(
      {
        id: sessionId,
        workspaceId,
        title: "Stale Sidecar",
        kind: "primary",
        status: "idle",
        parentSessionId: null,
        taskId: null,
        latestUserPrompt: "stale prompt",
        latestPromptId: null,
        latestToolCallId: null,
        latestToolName: null,
        lastMessageAt: null,
        messageCount: 0,
        compactedMessageCount: 0,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z"
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(projectDir, `${sessionId}-session.jsonl`),
    [
      JSON.stringify({
        id: "msg1",
        sessionId,
        sequenceNo: 1,
        role: "user",
        kind: "text",
        promptId: "prompt_real",
        contentText: "Use the real prompt from transcript.",
        contentJson: null,
        createdAt: "2025-01-01T00:00:00.000Z"
      })
    ].join("\n") + "\n"
  );

  const gateway = new ScriptedGateway(() => ({
    plan: null,
    turnLabel: "restored",
    finishReason: "stop",
    assistantText: "Resumed using transcript metadata.",
    toolCallId: null,
    trace: {
      request: {} as any,
      response: {
        finishReason: "stop",
        assistantText: "Resumed using transcript metadata.",
        selectedToolName: null,
        selectedArgumentsJson: null,
        streamed: false
      }
    }
  }));

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  assert.equal(opened.currentSession.id, sessionId);
  assert.equal(opened.currentSession.latestUserPrompt, "Use the real prompt from transcript.");
  assert.equal(opened.currentSession.status, "resuming");

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId
  });
  assert.match(selected.messages.at(-1)?.contentText ?? "", /Resumed using transcript metadata/);
});

test("runtime compacts long transcript context using a model-generated summary", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const workspaceId = workspaceIdFromRoot(workspaceRoot);
  const sessionId = "session_compact";
  const workspaceDir = path.join(dataRoot, "workspaces", workspaceId);
  fs.mkdirSync(path.join(workspaceDir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, "transcripts"), { recursive: true });

  fs.writeFileSync(
    path.join(workspaceDir, "workspace.json"),
    JSON.stringify({
      workspace: {
        id: workspaceId,
        name: path.basename(workspaceRoot),
        rootPath: workspaceRoot,
        lastOpenedAt: "2025-01-01T00:00:00.000Z"
      },
      currentSessionId: sessionId,
      sessionIds: [sessionId]
    })
  );
  fs.writeFileSync(
    path.join(workspaceDir, "sessions", `${sessionId}.json`),
    JSON.stringify(
      {
        id: sessionId,
        workspaceId,
        title: "Compaction Session",
        kind: "primary",
        status: "retrying",
        parentSessionId: null,
        taskId: null,
        latestUserPrompt: "Continue after the previous work.",
        latestToolCallId: null,
        latestToolName: null,
        lastMessageAt: "2025-01-01T00:00:31.000Z",
        messageCount: 31,
        compactedMessageCount: 0,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:31.000Z"
      },
      null,
      2
    )
  );

  const transcriptLines: string[] = [];
  for (let index = 1; index <= 31; index += 1) {
    transcriptLines.push(
      JSON.stringify({
        id: `msg${index}`,
        sessionId,
        sequenceNo: index,
        role: index % 2 === 0 ? "assistant" : "user",
        kind: index % 2 === 0 ? "text" : "text",
        contentText:
          index % 2 === 0
            ? `Completed step ${index} while touching /tmp/example-${index}.ts`
            : `User request ${index}`,
        contentJson: null,
        createdAt: `2025-01-01T00:00:${String(index).padStart(2, "0")}.000Z`
      })
    );
  }
  fs.writeFileSync(path.join(workspaceDir, "transcripts", `${sessionId}.jsonl`), `${transcriptLines.join("\n")}\n`);

  const gateway = new ScriptedGateway(
    () => ({
      plan: null,
      turnLabel: "compact",
      finishReason: "stop",
      assistantText: "Compaction complete.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Compaction complete.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    }),
    {
      textResponder: (input) =>
        input.messages.some(
          (message) =>
            message.role === "user" &&
            typeof message.content === "string" &&
            message.content.includes("Update the session memory")
        )
          ? [
              "# Session Title",
              "Compaction Session",
              "",
              "# Current State",
              "- Session memory captured completed earlier requests and example files.",
              "",
              "# Task Specification",
              "- Continue after the previous work.",
              "",
              "# Files and Functions",
              "- /tmp/example files were touched.",
              "",
              "# Workflow",
              "- Continue from the compacted context.",
              "",
              "# Errors and Corrections",
              "- None yet.",
              "",
              "# Open Questions",
              "- None yet.",
              "",
              "# Worklog",
              "- Earlier requests were completed."
            ].join("\n")
          : "Legacy compact summary should not be used when session memory is available.",
      contextBudget: {
        contextWindowTokens: 2_048,
        reservedOutputTokens: 256,
        compactionBufferTokens: 256,
        compactionTriggerTokens: 320,
        compactSummaryMaxTokens: 256
      }
    }
  );

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId
    });
    return selected.session.status === "idle";
  });

  const compaction = JSON.parse(
    fs.readFileSync(
      path.join(projectDirFromRoot(dataRoot, workspaceRoot), sessionId, "other", "compaction.json"),
      "utf8"
    )
  );
  assert.equal(compaction.summaryVersion, 3);
  assert.match(compaction.summaryText, /Session memory captured completed earlier requests/);
  assert.doesNotMatch(compaction.summaryText, /Legacy compact summary/);
  assert.ok(compaction.structuredSummary.facts.length > 0);
  assert.ok(compaction.structuredSummary.completedActions.length >= 0);
  const sessionMemory = fs.readFileSync(
    path.join(projectDirFromRoot(dataRoot, workspaceRoot), sessionId, "other", "session-memory.md"),
    "utf8"
  );
  assert.match(sessionMemory, /paopao-session-memory/);
  assert.match(sessionMemory, /Session memory captured completed earlier requests/);
  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId
  });
  const summaryMessage = selected.messages.find((message) => message.kind === "summary");
  assert.ok(summaryMessage);
  assert.equal(summaryMessage?.parentMessageId, null);
  assert.ok(summaryMessage?.logicalParentMessageId);
});

test("runtime supports sidechain subagent sessions and task persistence", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const gateway = new ScriptedGateway((input) => {
    const assistantText = getAssistantText(input.prompt.queryMessages);
    const isSidechain = input.prompt.systemPrompt.includes("Session kind: sidechain.");

    if (isSidechain) {
      return {
        plan: null,
        turnLabel: "sidechain-final",
        finishReason: "stop",
        assistantText: "Sidechain finished by inspecting the delegated task.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Sidechain finished by inspecting the delegated task.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    if (!assistantText.includes("Delegating the inspection to a sidechain.")) {
      return {
        plan: createToolPlanFromInput(
          "Subagent",
          {
            title: "Inspect module",
            prompt: "Inspect the module and summarize the result."
          },
          { workspaceRoot }
        ),
        turnLabel: "subagent",
        finishReason: "tool_calls",
        assistantText: "Delegating the inspection to a sidechain.",
        toolCallId: "tool_subagent",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Delegating the inspection to a sidechain.",
            selectedToolName: "Subagent",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "primary-final",
      finishReason: "stop",
      assistantText: "Primary session integrated the sidechain result.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Primary session integrated the sidechain result.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Inspect the module with a subagent."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  }, 10_000);

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const mainTranscriptPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    `${opened.currentSession.id}-session.jsonl`
  );
  assert.ok(fs.existsSync(mainTranscriptPath));
  const sidechainSession = selected.sessions.find(
    (session) => session.parentSessionId === opened.currentSession.id && session.kind === "sidechain"
  );
  assert.ok(sidechainSession);

  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  const taskDirCandidates = fs
    .readdirSync(projectDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(projectDir, entry.name, "other", "tasks"))
    .filter((candidate) => fs.existsSync(candidate));
  const taskFiles = fs.readdirSync(taskDirCandidates[0]!);
  assert.ok(taskFiles.length > 0);

  const task = JSON.parse(
    fs.readFileSync(
      path.join(taskDirCandidates[0]!, taskFiles[0]),
      "utf8"
    )
  );
  assert.equal(task.status, "completed");
  assert.equal(task.childSessionId, sidechainSession?.id);
  assert.match(selected.messages.at(-1)?.contentText ?? "", /integrated the sidechain result/);
  assert.ok(selected.messages.every((message) => message.isSidechain === false));

  const sidechainSelected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: sidechainSession!.id
  });
  const subagentTranscriptPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    opened.currentSession.id,
    "subagents",
    `agent-${sidechainSession!.id}.jsonl`
  );
  const subagentMetadataPath = subagentTranscriptPath.replace(/\.jsonl$/, ".meta.json");
  assert.ok(fs.existsSync(subagentTranscriptPath));
  assert.ok(fs.existsSync(subagentMetadataPath));
  const subagentMetadata = JSON.parse(fs.readFileSync(subagentMetadataPath, "utf8"));
  assert.equal(subagentMetadata.agentType, "general-purpose");
  assert.equal(subagentMetadata.description, "Inspect the module and summarize the result.");
  assert.ok(sidechainSelected.messages.every((message) => message.isSidechain === true));
  const sidechainPromptIds = new Set(sidechainSelected.messages.map((message) => message.promptId));
  assert.equal(sidechainPromptIds.size, 1);
  assert.ok(sidechainSelected.messages.every((message) => message.taskId === task.id));
});

test("runtime applies subagent agent type prompt, memory scope, and tool filtering", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const forbiddenFile = path.join(workspaceRoot, "explorer-should-not-write.txt");
  let sawExplorerPrompt = false;

  const gateway = new ScriptedGateway((input) => {
    const assistantText = getAssistantText(input.prompt.queryMessages);
    const isExplorerSidechain = input.prompt.systemPrompt.includes("Agent type: explorer.");

    if (isExplorerSidechain) {
      sawExplorerPrompt =
        input.prompt.systemPrompt.includes("read-only codebase exploration agent") &&
        input.prompt.availableToolNames.includes("Read") &&
        !input.prompt.availableToolNames.includes("Write") &&
        input.prompt.queryMessages.some(
          (message) =>
            message.role === "system" &&
            typeof message.content === "string" &&
            message.content.includes("agent:explorer") &&
            message.content.includes("Explorer agents prefer grep before broad reads.")
        );

      if (!hasToolCall(input.prompt.queryMessages, "Write")) {
        return {
          plan: createToolPlanFromInput(
            "Write",
            {
              file_path: forbiddenFile,
              content: "should not be written"
            },
            { workspaceRoot }
          ),
          turnLabel: "explorer-forbidden-write",
          finishReason: "tool_calls",
          assistantText: "Trying a forbidden write.",
          toolCallId: "tool_explorer_write",
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Trying a forbidden write.",
              selectedToolName: "Write",
              selectedArgumentsJson: "{}",
              streamed: false
            }
          }
        };
      }

      return {
        plan: null,
        turnLabel: "explorer-final",
        finishReason: "stop",
        assistantText: "Explorer reported findings without writing.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Explorer reported findings without writing.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    if (!assistantText.includes("Delegating to explorer.")) {
      return {
        plan: createToolPlanFromInput(
          "Subagent",
          {
            title: "Explore module",
            prompt: "Explore the module and summarize findings.",
            agent_type: "explorer"
          },
          { workspaceRoot }
        ),
        turnLabel: "spawn-explorer",
        finishReason: "tool_calls",
        assistantText: "Delegating to explorer.",
        toolCallId: "tool_explorer_subagent",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Delegating to explorer.",
            selectedToolName: "Subagent",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "primary-after-explorer",
      finishReason: "stop",
      assistantText: "Primary received the explorer findings.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Primary received the explorer findings.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  const explorerMemoryDir = path.join(projectDir, "agent-memory", "explorer");
  fs.mkdirSync(explorerMemoryDir, { recursive: true });
  fs.writeFileSync(
    path.join(explorerMemoryDir, "search-style.md"),
    [
      "---",
      'title: "Explorer Search Style"',
      'description: "Explorer search guidance."',
      "type: project",
      "updatedAt: 2026-04-07T00:00:00.000Z",
      "---",
      "",
      "Explorer agents prefer grep before broad reads.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(explorerMemoryDir, "MEMORY.md"),
    "# Agent Memory Index: explorer\n\n- [Explorer Search Style](search-style.md) - Explorer search guidance.\n",
    "utf8"
  );

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Use an explorer subagent to inspect the module."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  }, 10_000);

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const sidechainSession = selected.sessions.find(
    (session) => session.parentSessionId === opened.currentSession.id && session.kind === "sidechain"
  );
  assert.ok(sidechainSession);
  assert.equal(sawExplorerPrompt, true);
  assert.equal(fs.existsSync(forbiddenFile), false);

  const subagentMetadataPath = path.join(
    projectDir,
    opened.currentSession.id,
    "subagents",
    `agent-${sidechainSession!.id}.meta.json`
  );
  const subagentMetadata = JSON.parse(fs.readFileSync(subagentMetadataPath, "utf8"));
  assert.equal(subagentMetadata.agentType, "explorer");

  const sidechainSelected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: sidechainSession!.id
  });
  const toolError = sidechainSelected.messages.find(
    (message) => message.role === "tool" && message.kind === "error"
  );
  assert.equal(toolError?.contentJson?.code, "tool_not_allowed");
  assert.match(toolError?.contentText ?? "", /not available to explorer agents/);
});

test("runtime propagates prompt metadata across a single user turn", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "prompt-id.txt");
  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Write")) {
      return {
        plan: createToolPlanFromInput(
          "Write",
          {
            file_path: targetFile,
            content: "hello"
          },
          { workspaceRoot }
        ),
        turnLabel: "write",
        finishReason: "tool_calls",
        assistantText: "Writing prompt metadata file.",
        toolCallId: "tool_prompt",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Writing prompt metadata file.",
            selectedToolName: "Write",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "final",
      finishReason: "stop",
      assistantText: "Prompt metadata run completed.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Prompt metadata run completed.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Write a file so prompt metadata is exercised."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const promptIds = new Set(selected.messages.map((message) => message.promptId));
  assert.equal(promptIds.size, 1);
  assert.ok([...promptIds][0]);
  assert.equal(selected.messages[0]?.parentMessageId, null);
  assert.equal(selected.messages[1]?.parentMessageId, selected.messages[0]?.id);
  assert.equal(selected.messages[2]?.parentMessageId, selected.messages[1]?.id);
  assert.equal(selected.messages[3]?.parentMessageId, selected.messages[2]?.id);
});

test("runtime persists oversized tool results and keeps a preview in transcript", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Bash")) {
      return {
        plan: createToolPlanFromInput(
          "Bash",
          {
            command: `node -e "process.stdout.write('x'.repeat(25050))"`,
            description: "Emit a large stdout payload"
          },
          { workspaceRoot }
        ),
        turnLabel: "bash",
        finishReason: "tool_calls",
        assistantText: "Running a large bash command.",
        toolCallId: "tool_bash_large",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Running a large bash command.",
            selectedToolName: "Bash",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "final",
      finishReason: "stop",
      assistantText: "Large output handled.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Large output handled.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Run a large command."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const toolResult = selected.messages.find(
    (message) => message.role === "tool" && message.kind === "tool_result"
  );
  const payload = toolResult?.contentJson as
    | {
        artifact?: { path?: string; sizeBytes?: number } | null;
        llmContent?: { persisted_output?: { path?: string; size_bytes?: number } | null } | null;
      }
    | undefined;

  assert.ok(payload?.artifact?.path);
  assert.ok(fs.existsSync(payload.artifact.path!));
  assert.ok((payload.artifact?.sizeBytes ?? 0) > 20_000);
  assert.match(payload?.artifact?.path ?? "", /tool-results/);
  assert.equal(
    payload?.llmContent?.persisted_output?.path,
    payload?.artifact?.path
  );
  assert.match(toolResult?.contentText ?? "", /^x+/);
});

test("runtime microcompacts older long tool outputs before the next model turn", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const observedToolContents: string[] = [];

  const gateway = new ScriptedGateway((input) => {
    const toolMessages = input.prompt.queryMessages.filter((message) => message.role === "tool");

    if (toolMessages.length >= 5) {
      observedToolContents.push(
        ...toolMessages.map((message) =>
          message.role === "tool" ? message.content : ""
        )
      );
      return {
        plan: null,
        turnLabel: "final",
        finishReason: "stop",
        assistantText: "Microcompact complete.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Microcompact complete.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    const step = toolMessages.length + 1;
    return {
      plan: createToolPlanFromInput(
        "Bash",
        {
          command: `node -e "process.stdout.write('step-${step}:' + 'x'.repeat(25050))"`,
          description: `Emit large stdout payload ${step}`
        },
        { workspaceRoot }
      ),
      turnLabel: `bash-${step}`,
      finishReason: "tool_calls",
      assistantText: `Running bash payload ${step}.`,
      toolCallId: `tool_bash_${step}`,
      trace: {
        request: {} as any,
        response: {
          finishReason: "tool_calls",
          assistantText: `Running bash payload ${step}.`,
          selectedToolName: "Bash",
          selectedArgumentsJson: "{}",
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Run several large bash commands and then stop."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  }, 10_000);

  assert.equal(observedToolContents.length, 5);
  assert.match(observedToolContents[0] ?? "", /Older Bash result compacted for model context/);
  assert.match(observedToolContents[0] ?? "", /Full output stored at/);
  assert.match(observedToolContents.at(-1) ?? "", /^step-5:/);
});

test("runtime resumes from compacted context and continues after workspace reopen", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const workspaceId = workspaceIdFromRoot(workspaceRoot);
  const sessionId = "session_compacted_resume";
  const legacyWorkspaceDir = path.join(dataRoot, "workspaces", workspaceId);
  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  const sessionOtherDir = path.join(projectDir, sessionId, "other");
  let sawCompactionPrelude = false;
  let sawCompactedPrompt = false;

  fs.mkdirSync(path.join(legacyWorkspaceDir, "sessions"), { recursive: true });
  fs.mkdirSync(sessionOtherDir, { recursive: true });

  fs.writeFileSync(
    path.join(legacyWorkspaceDir, "workspace.json"),
    JSON.stringify({
      workspace: {
        id: workspaceId,
        name: path.basename(workspaceRoot),
        rootPath: workspaceRoot,
        lastOpenedAt: "2025-01-01T00:00:00.000Z"
      },
      currentSessionId: sessionId,
      sessionIds: [sessionId]
    })
  );
  fs.writeFileSync(
    path.join(legacyWorkspaceDir, "sessions", `${sessionId}.json`),
    JSON.stringify(
      {
        id: sessionId,
        workspaceId,
        title: "Compacted Resume",
        kind: "primary",
        status: "retrying",
        parentSessionId: null,
        taskId: null,
        latestUserPrompt: "Continue from the compacted context and finish the task.",
        latestPromptId: "prompt_resume_compacted",
        latestToolCallId: null,
        latestToolName: null,
        lastMessageAt: "2025-01-01T00:00:10.000Z",
        messageCount: 10,
        compactedMessageCount: 8,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:10.000Z"
      },
      null,
      2
    )
  );

  const transcriptLines = [
    {
      id: "msg1",
      sessionId,
      sequenceNo: 1,
      role: "user",
      kind: "text",
      contentText: "Earlier user request 1",
      contentJson: null,
      createdAt: "2025-01-01T00:00:01.000Z"
    },
    {
      id: "msg2",
      sessionId,
      sequenceNo: 2,
      role: "assistant",
      kind: "text",
      contentText: "Earlier assistant step 2",
      contentJson: null,
      createdAt: "2025-01-01T00:00:02.000Z"
    },
    {
      id: "msg3",
      sessionId,
      sequenceNo: 3,
      role: "user",
      kind: "text",
      contentText: "Earlier user request 3",
      contentJson: null,
      createdAt: "2025-01-01T00:00:03.000Z"
    },
    {
      id: "msg4",
      sessionId,
      sequenceNo: 4,
      role: "assistant",
      kind: "text",
      contentText: "Earlier assistant step 4",
      contentJson: null,
      createdAt: "2025-01-01T00:00:04.000Z"
    },
    {
      id: "msg5",
      sessionId,
      sequenceNo: 5,
      role: "user",
      kind: "text",
      contentText: "Earlier user request 5",
      contentJson: null,
      createdAt: "2025-01-01T00:00:05.000Z"
    },
    {
      id: "msg6",
      sessionId,
      sequenceNo: 6,
      role: "assistant",
      kind: "text",
      contentText: "Earlier assistant step 6",
      contentJson: null,
      createdAt: "2025-01-01T00:00:06.000Z"
    },
    {
      id: "msg7",
      sessionId,
      sequenceNo: 7,
      role: "user",
      kind: "text",
      contentText: "Earlier user request 7",
      contentJson: null,
      createdAt: "2025-01-01T00:00:07.000Z"
    },
    {
      id: "msg8",
      sessionId,
      sequenceNo: 8,
      role: "assistant",
      kind: "text",
      contentText: "Earlier assistant step 8",
      contentJson: null,
      createdAt: "2025-01-01T00:00:08.000Z"
    },
    {
      id: "msg9",
      sessionId,
      sequenceNo: 9,
      role: "system",
      kind: "summary",
      contentText: "Transcript compacted for model context.",
      contentJson: {
        upToSequenceNo: 8,
        summaryVersion: 3,
        structuredSummary: {
          facts: ["Earlier user goals were captured."],
          completedActions: ["Earlier assistant steps were completed."],
          openQuestions: [],
          filesTouched: ["D:/githubProjects/paopaobot2/example.ts"],
          taskState: ["Ready to continue."]
        }
      },
      createdAt: "2025-01-01T00:00:09.000Z"
    },
    {
      id: "msg10",
      sessionId,
      sequenceNo: 10,
      role: "user",
      kind: "text",
      promptId: "prompt_resume_compacted",
      contentText: "Continue from the compacted context and finish the task.",
      contentJson: null,
      createdAt: "2025-01-01T00:00:10.000Z"
    }
  ];
  fs.writeFileSync(
    path.join(projectDir, `${sessionId}-session.jsonl`),
    `${transcriptLines.map((line) => JSON.stringify(line)).join("\n")}\n`
  );
  fs.writeFileSync(
    path.join(sessionOtherDir, "compaction.json"),
    JSON.stringify(
      {
        sessionId,
        upToSequenceNo: 8,
        summaryText: "Compacted summary from earlier work.",
        summaryVersion: 3,
        structuredSummary: {
          facts: ["Earlier user goals were captured."],
          completedActions: ["Earlier assistant steps were completed."],
          openQuestions: [],
          filesTouched: ["D:/githubProjects/paopaobot2/example.ts"],
          taskState: ["Ready to continue."]
        },
        createdAt: "2025-01-01T00:00:09.000Z"
      },
      null,
      2
    )
  );

  const gateway = new ScriptedGateway((input) => {
    sawCompactedPrompt = input.prompt.compacted;
    sawCompactionPrelude = input.prompt.queryMessages.some(
      (message) =>
        message.role === "system" &&
        typeof message.content === "string" &&
        message.content.includes("Compacted transcript summary.")
    );

    return {
      plan: null,
      turnLabel: "resume-compacted",
      finishReason: "stop",
      assistantText: "Resumed successfully from compacted context.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Resumed successfully from compacted context.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId
    });
    return selected.session.status === "idle";
  });

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId
  });
  assert.equal(sawCompactedPrompt, true);
  assert.equal(sawCompactionPrelude, true);
  assert.match(selected.messages.at(-1)?.contentText ?? "", /Resumed successfully from compacted context/);
});
