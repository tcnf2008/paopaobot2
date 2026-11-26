import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { getTranscriptMessageMetadata, getTranscriptToolName, type TranscriptMessageSnapshot } from "@paopao/shared";
import { createPaopaoRuntime } from "./index.ts";
import { ModelGateway, type ModelTextGenerationPurpose } from "./model/gateway.ts";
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
  const wsId = workspaceIdFromRoot(rootPath);
  return path.join(dataRoot, "workspaces", wsId);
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
      "tool_calls" in message &&
      Array.isArray(message.tool_calls) &&
      message.tool_calls.some((toolCall) => toolCall.function.name === toolName)
  );
}

function getSystemMessages(messages: QueryProtocolMessage[]): string[] {
  return messages
    .filter((message) => message.role === "system" && typeof message.content === "string")
    .map((message) => message.content as string);
}

function hasSystemNote(messages: QueryProtocolMessage[], ...fragments: string[]): boolean {
  return getSystemMessages(messages).some((content) =>
    fragments.every((fragment) => content.includes(fragment))
  );
}

function findTranscriptToolMessage(
  messages: TranscriptMessageSnapshot[],
  kind: TranscriptMessageSnapshot["kind"],
  toolName?: string
): TranscriptMessageSnapshot | undefined {
  return messages.find(
    (message) =>
      message.kind === kind &&
      (toolName === undefined || getTranscriptToolName(message) === toolName)
  );
}

function findTranscriptToolMessages(
  messages: TranscriptMessageSnapshot[],
  kind: TranscriptMessageSnapshot["kind"],
  toolNames?: string[]
): TranscriptMessageSnapshot[] {
  return messages.filter(
    (message) =>
      message.kind === kind &&
      (toolNames === undefined || toolNames.includes(getTranscriptToolName(message) ?? ""))
  );
}

function isMemoryExtractionTurn(messages: QueryProtocolMessage[]): boolean {
  const systemPrompt = getSystemMessages(messages).join("\n");
  const promptText = messages
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
  return (
    (
      (promptText.includes("# Memory Extraction") && promptText.includes("memory_root:")) ||
      promptText.includes("workspace memory extraction subagent")
    ) &&
    (
      systemPrompt.includes("memory-extractor") ||
      systemPrompt.includes("后台 memory extractor") ||
      systemPrompt.includes("background memory extractor")
    )
  );
}

function isProjectMemoryExtractionTurn(messages: QueryProtocolMessage[]): boolean {
  const promptText = messages
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
  return (
    promptText.includes("workspace memory extraction subagent") ||
    promptText.includes("target: project")
  );
}

function buildNoopDecision(
  assistantText = "No durable memory found.",
  turnLabel = "memory-extractor-noop"
): QueryTurnDecision {
  return {
    plan: null,
    turnLabel,
    finishReason: "stop",
    assistantText,
    toolCallId: null,
    trace: {
      request: {} as any,
      response: {
        finishReason: "stop",
        assistantText,
        selectedToolName: null,
        selectedArgumentsJson: null,
        streamed: false
      }
    }
  };
}

class ScriptedGateway extends ModelGateway {
  constructor(
    private readonly responder: (
      input: QueryTurnProviderRequest
    ) => Promise<QueryTurnDecision> | QueryTurnDecision,
    private readonly scriptedOptions?: {
      allowUnhandledMemoryExtractionTurns?: boolean;
      textResponder?: (input: {
        workspaceRoot: string;
        messages: QueryProtocolMessage[];
        maxOutputTokens?: number;
        sessionId?: string | null;
        purpose?: ModelTextGenerationPurpose;
      }) => Promise<string | null> | string | null;
      contextBudget?: Partial<ContextBudgetSettings>;
    }
  ) {
    super({ contextBudget: scriptedOptions?.contextBudget });
  }

  override get hasQueryTurn(): boolean {
    return true;
  }

  override async *streamQueryTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    if (
      !this.scriptedOptions?.allowUnhandledMemoryExtractionTurns &&
      isMemoryExtractionTurn(input.prompt.queryMessages)
    ) {
      yield {
        type: "decision",
        decision: buildNoopDecision()
      };
      return;
    }

    yield {
      type: "decision",
      decision: await this.responder(input)
    };
  }

  override async runQueryTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision> {
    return await this.responder(input);
  }

  override async generateText(input: {
    workspaceRoot: string;
    messages: QueryProtocolMessage[];
    maxOutputTokens?: number;
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
  }): Promise<string | null> {
    if (!this.scriptedOptions?.textResponder) {
      return null;
    }

    return await this.scriptedOptions.textResponder(input);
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
    accessPermission: "workspace_only",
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

test("runtime forwards sessionId to the query turn provider", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const seenSessionIds: Array<string | null | undefined> = [];

  const gateway = new ScriptedGateway((input) => {
    seenSessionIds.push(input.sessionId);
    return {
      plan: null,
      turnLabel: "session-id-forwarding",
      finishReason: "stop",
      assistantText: "Session forwarded.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Session forwarded.",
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
    content: "Say hello."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  assert.deepEqual(seenSessionIds, [opened.currentSession.id]);
});

test("runtime app snapshots include the visible skill library", () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const runtime = createPaopaoRuntime({
    dataRoot,
    repoRoot: process.cwd()
  });

  const snapshot = runtime.openWorkspaceForApp(workspaceRoot);

  assert.ok(snapshot.skillLibrary.skills.length > 0);
  assert.ok(snapshot.skillLibrary.skills.some((skill) => skill.id === "skill:builtin:repo-onboarding"));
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
      "user:tool_result",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:tool_use",
      "user:tool_result",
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
      "user:tool_result",
      "user:tool_result",
      "assistant:text"
    ]
  );
  assert.equal(selected.messages[1]?.contentText, "Creating the file first.");
  assert.equal(selected.messages[3]?.contentText, "Then verifying its contents.");
  const readResult = selected.messages.find(
    (message) => message.kind === "tool_result" && getTranscriptToolName(message) === "Read"
  );
  assert.match(readResult?.contentText ?? "", /hello from batched tools/);
});

test("runtime extracts durable memories and injects them on later turns", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "memory-note.txt");
  const memoryRoot = path.join(projectDirFromRoot(dataRoot, workspaceRoot), "memory");
  const memoryExtractorSessionIds = new Set<string>();
  let memoryExtractorWriteCount = 0;
  let memoryExtractionHandled = false;
  let sawProjectMemoryRecallGuidance = false;

  const gateway = new ScriptedGateway((input) => {
    const isMemoryExtractorTurn = isMemoryExtractionTurn(input.prompt.queryMessages);

    if (isMemoryExtractorTurn) {
      memoryExtractorSessionIds.add(input.sessionId ?? "unknown-session");
      const isProjectTarget = isProjectMemoryExtractionTurn(input.prompt.queryMessages);

      if (isProjectTarget && !memoryExtractionHandled) {
        memoryExtractionHandled = true;
        memoryExtractorWriteCount += 1;
        const durableMemoryPlan = createToolPlanFromInput(
          "Write",
          {
            file_path: "durable-memory-policy.md",
            content: [
              "---",
              'title: "Durable Memory Policy"',
              'description: "How paopao should store stable project memory."',
              "type: strategy",
              "updatedAt: 2026-04-15T00:00:00.000Z",
              "---",
              "",
              "# Durable Memory Policy",
              "",
              "Prefer durable markdown memory for stable project conventions.",
              "",
              "This topic is the canonical place for stable project conventions."
            ].join("\n")
          },
          { workspaceRoot: memoryRoot }
        );
        const manifestPlan = createToolPlanFromInput(
          "Write",
          {
            file_path: "MEMORY.md",
            content: [
              "# Project Memory",
              "",
              "- [Durable Memory Policy](durable-memory-policy.md) - How paopao should store stable project memory.",
              ""
            ].join("\n")
          },
          { workspaceRoot: memoryRoot }
        );
        return {
          plan: null,
          plans: [durableMemoryPlan, manifestPlan],
          turnLabel: "memory-extractor-write",
          finishReason: "tool_calls",
          assistantText: "Writing durable project memory.",
          toolCallId: "tool_memory_extractor_write",
          toolCalls: [
            {
              id: "tool_memory_extractor_topic",
              name: "Write",
              argumentsJson: JSON.stringify({
                file_path: durableMemoryPlan.input.file_path,
                content: durableMemoryPlan.input.content
              })
            },
            {
              id: "tool_memory_extractor_manifest",
              name: "Write",
              argumentsJson: JSON.stringify({
                file_path: manifestPlan.input.file_path,
                content: manifestPlan.input.content
              })
            }
          ],
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Writing durable project memory.",
              selectedToolName: "Write",
              selectedArgumentsJson: durableMemoryPlan.inputJson,
              streamed: false
            }
          }
        };
      }

      return {
        plan: null,
        turnLabel: "memory-extractor-noop",
        finishReason: "stop",
        assistantText: "No durable memory found.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "No durable memory found.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    const isRecallTurn = input.prompt.queryMessages.some(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.includes("Recall the durable memory policy")
    );
    if (isRecallTurn) {
      sawProjectMemoryRecallGuidance =
        hasSystemNote(
          input.prompt.queryMessages,
          "Project durable memory manifest",
          "verify against the current repository state before relying on it"
        ) &&
        hasSystemNote(
          input.prompt.queryMessages,
          "Relevant durable memories",
          "verify it against the current repository state before relying on it"
        );
      return {
        plan: null,
        turnLabel: "project-memory-recall-final",
        finishReason: "stop",
        assistantText: "Project memory recall completed.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Project memory recall completed.",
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
  }, {
    allowUnhandledMemoryExtractionTurns: true
  });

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
    memoryRoot,
    "durable-memory-policy.md"
  );
  await waitFor(() => fs.existsSync(memoryPath));
  assert.match(fs.readFileSync(memoryPath, "utf8"), /Prefer durable markdown memory/);
  const projectManifest = fs.readFileSync(
    path.join(projectDirFromRoot(dataRoot, workspaceRoot), "memory", "MEMORY.md"),
    "utf8"
  );
  assert.match(projectManifest, /# Project Memory/);
  assert.match(projectManifest, /\[Durable Memory Policy\]\(durable-memory-policy\.md\)/);
  assert.doesNotMatch(projectManifest, /## Core/);
  assert.doesNotMatch(projectManifest, /## Memory Map/);
  assert.equal(memoryExtractorWriteCount, 1);
  assert.ok(memoryExtractorSessionIds.size >= 1);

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
    return selected.session.status === "idle" &&
      /Project memory recall completed/.test(selected.messages.at(-1)?.contentText ?? "");
  });
  assert.equal(sawProjectMemoryRecallGuidance, true);
});

test("runtime migrates legacy project memory to workspace memory v2 on workspace open", () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  const memoryDir = path.join(projectDir, "memory");
  fs.mkdirSync(memoryDir, { recursive: true });

  fs.writeFileSync(
    path.join(memoryDir, "testing-workflow.md"),
    [
      "---",
      'title: "Testing Workflow"',
      'description: "How the repo should run tests."',
      "type: strategy",
      "updatedAt: 2026-04-10T00:00:00.000Z",
      "---",
      "",
      "Prefer integration-style tests for persistence changes.",
      "",
      "Why: mocks previously missed a migration failure.",
      "",
      "How to apply: hit a real database when touching persistence behavior.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(memoryDir, "auth-rewrite-context.md"),
    [
      "---",
      'title: "Auth Rewrite Context"',
      'description: "Why the auth middleware rewrite matters."',
      "type: fact",
      "updatedAt: 2026-04-11T00:00:00.000Z",
      "---",
      "",
      "The auth middleware rewrite is driven by compliance requirements around session token storage.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(memoryDir, "MEMORY.md"),
    [
      "# Project Memory",
      "",
      "## Core",
      "- Testing Workflow: Prefer integration-style tests for persistence changes.",
      "- Auth Rewrite Context: Auth rewrite is compliance-driven.",
      "",
      "## Memory Map",
      "- [Testing Workflow](testing-workflow.md) - How the repo should run tests.",
      "- [Auth Rewrite Context](auth-rewrite-context.md) - Why the auth middleware rewrite matters.",
      ""
    ].join("\n"),
    "utf8"
  );

  const runtime = createPaopaoRuntime({ dataRoot });
  const opened = runtime.openWorkspace(workspaceRoot);

  assert.equal(opened.workspace.rootPath, workspaceRoot);
  assert.match(fs.readFileSync(path.join(memoryDir, "testing-workflow.md"), "utf8"), /type: feedback/);
  assert.match(fs.readFileSync(path.join(memoryDir, "auth-rewrite-context.md"), "utf8"), /type: project/);

  const manifest = fs.readFileSync(path.join(memoryDir, "MEMORY.md"), "utf8");
  assert.match(manifest, /# Project Memory/);
  assert.doesNotMatch(manifest, /## Core/);
  assert.doesNotMatch(manifest, /## Memory Map/);
  assert.match(manifest, /\[Testing Workflow\]\(testing-workflow\.md\)/);
  assert.match(manifest, /\[Auth Rewrite Context\]\(auth-rewrite-context\.md\)/);

  const schemaPath = path.join(memoryDir, ".memory-schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as {
    scope?: string;
    version?: number;
  };
  assert.equal(schema.scope, "project");
  assert.equal(schema.version, 2);

  const logText = fs.readFileSync(path.join(memoryDir, "CONSOLIDATION_LOG.jsonl"), "utf8");
  assert.match(logText, /"action":"workspace_memory_v2_topic_migrated"/);
  assert.match(logText, /"action":"workspace_memory_v2_manifest_rebuilt"/);
  assert.match(logText, /"action":"workspace_memory_v2_migration_completed"/);
});

test("runtime project memory v2 migration is idempotent after schema marker is written", () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  const memoryDir = path.join(projectDir, "memory");
  fs.mkdirSync(memoryDir, { recursive: true });

  fs.writeFileSync(
    path.join(memoryDir, "user-preferences.md"),
    [
      "---",
      'title: "User Preferences"',
      'description: "The user prefers terse responses."',
      "type: user",
      "updatedAt: 2026-04-12T00:00:00.000Z",
      "---",
      "",
      "Keep responses terse and skip trailing summaries.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(memoryDir, "MEMORY.md"),
    [
      "# Project Memory",
      "",
      "- [User Preferences](user-preferences.md) - The user prefers terse responses.",
      ""
    ].join("\n"),
    "utf8"
  );

  const runtime = createPaopaoRuntime({ dataRoot });
  runtime.openWorkspace(workspaceRoot);
  const firstLog = fs.readFileSync(path.join(memoryDir, "CONSOLIDATION_LOG.jsonl"), "utf8");
  const firstSchema = fs.readFileSync(path.join(memoryDir, ".memory-schema.json"), "utf8");

  runtime.openWorkspace(workspaceRoot);
  const secondLog = fs.readFileSync(path.join(memoryDir, "CONSOLIDATION_LOG.jsonl"), "utf8");
  const secondSchema = fs.readFileSync(path.join(memoryDir, ".memory-schema.json"), "utf8");

  assert.equal(firstSchema, secondSchema);
  assert.equal(
    (secondLog.match(/workspace_memory_v2_migration_completed/g) ?? []).length,
    1
  );
  assert.equal(
    (secondLog.match(/workspace_memory_v2_topic_migrated/g) ?? []).length,
    0
  );
  assert.equal(firstLog, secondLog);
});
test("runtime exposes durable memory read, search, and write tools", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  let sawAgentMemoryNote = false;
  let memoryExtractCallCount = 0;
  const gateway = new ScriptedGateway(
    (input) => {
      const isAgentRecallTurn = input.prompt.queryMessages.some(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content.includes("Recall the agent memory workflow")
      );
      if (isAgentRecallTurn) {
        sawAgentMemoryNote =
          hasSystemNote(input.prompt.queryMessages, "Agent durable memory manifest (primary)", "Memory Tool Workflow") &&
          hasSystemNote(
            input.prompt.queryMessages,
            "Relevant durable memories",
            "Memory tools write and read durable markdown topics"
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
              type: "strategy",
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
      textResponder: (input) => {
        if (input.purpose === "memory_extract") {
          memoryExtractCallCount += 1;
        }
        return null;
      }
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
    dataRoot,
    "memory",
    "agent",
    "primary",
    "MEMORY.md"
  );
  assert.match(fs.readFileSync(memoryPath, "utf8"), /# Agent Memory: primary/);
  assert.match(fs.readFileSync(memoryPath, "utf8"), /\[Memory Tool Workflow\]\(memory-tool-workflow\.md\)/);
  assert.equal(memoryExtractCallCount, 0);

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const memoryToolResults = findTranscriptToolMessages(selected.messages, "tool_result", [
    "MemoryWrite",
    "MemorySearch",
    "MemoryRead"
  ]);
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

test("runtime writes structured file change display payloads for file writes", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "change-note.ts");

  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Write")) {
      return {
        plan: createToolPlanFromInput(
          "Write",
          {
            file_path: targetFile,
            content: "export const value = 1;\nconsole.log(value);\n"
          },
          { workspaceRoot }
        ),
        turnLabel: "write-with-display",
        finishReason: "tool_calls",
        assistantText: "Writing the file with a display payload.",
        toolCallId: "tool_write_with_display",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Writing the file with a display payload.",
            selectedToolName: "Write",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "write-with-display-final",
      finishReason: "stop",
      assistantText: "Done.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Done.",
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
    content: "Create the file."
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
  const writeResult = selected.messages.find(
    (message) => message.kind === "tool_result" && getTranscriptToolName(message) === "Write"
  );
  assert.ok(writeResult);
  const payload = writeResult.contentJson as
    | {
        display?: {
          kind?: string;
          action?: string;
          displayPath?: string;
          additions?: number;
          deletions?: number;
          hunks?: Array<{ header?: string; lines?: Array<{ type?: string; text?: string }> }>;
        };
      }
    | null
    | undefined;
  assert.equal(payload?.display?.kind, "file_change");
  assert.equal(payload?.display?.action, "created");
  assert.equal(payload?.display?.displayPath, "change-note.ts");
  assert.equal(payload?.display?.additions, 2);
  assert.equal(payload?.display?.deletions, 0);
  assert.equal(Array.isArray(payload?.display?.hunks), true);
  assert.equal(payload?.display?.hunks?.[0]?.header, "@@ -1,0 +1,2 @@");
  assert.equal(
    payload?.display?.hunks?.[0]?.lines?.every((line) => line.type === "add"),
    true
  );
});

test("runtime supports global durable memory writes and recall", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  let sawGlobalMemoryNote = false;
  const gateway = new ScriptedGateway((input) => {
    const isRecallTurn = input.prompt.queryMessages.some(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.includes("Recall the global tool policy")
    );
    if (isRecallTurn) {
      sawGlobalMemoryNote =
        hasSystemNote(input.prompt.queryMessages, "Global durable memory manifest", "Global Agent Policy") &&
        hasSystemNote(
          input.prompt.queryMessages,
          "Relevant durable memories",
          "Prefer durable tools before ad-hoc shell commands"
        );
      return {
        plan: null,
        turnLabel: "global-memory-recall-final",
        finishReason: "stop",
        assistantText: "Global memory recall completed.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Global memory recall completed.",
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
            slug: "global-agent-policy",
            title: "Global Agent Policy",
            description: "Global runtime tool policy.",
            content: "Prefer durable tools before ad-hoc shell commands.",
            type: "strategy",
            scope: "global"
          },
          { workspaceRoot }
        ),
        turnLabel: "write-global-memory",
        finishReason: "tool_calls",
        assistantText: "Writing global memory.",
        toolCallId: "tool_global_memory_write",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Writing global memory.",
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
            query: "durable tools",
            scope: "global"
          },
          { workspaceRoot }
        ),
        turnLabel: "search-global-memory",
        finishReason: "tool_calls",
        assistantText: "Searching global memory.",
        toolCallId: "tool_global_memory_search",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Searching global memory.",
            selectedToolName: "MemorySearch",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

      return {
        plan: null,
        turnLabel: "global-memory-final",
        finishReason: "stop",
        assistantText: "Global memory tools completed.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Global memory tools completed.",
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
    content: "Store the global tool policy."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const globalMemoryPath = path.join(dataRoot, "memory", "global", "MEMORY.md");
  const globalMemoryTopicPath = path.join(dataRoot, "memory", "global", "global-agent-policy.md");
  await waitFor(() => fs.existsSync(globalMemoryTopicPath));
  assert.match(fs.readFileSync(globalMemoryPath, "utf8"), /# Global Memory/);
  assert.match(fs.readFileSync(globalMemoryPath, "utf8"), /\[Global Agent Policy\]\(global-agent-policy\.md\)/);
  assert.match(fs.readFileSync(globalMemoryTopicPath, "utf8"), /Prefer durable tools before ad-hoc shell commands/);

  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Recall the global tool policy."
  });
  await waitFor(async () => {
    const nextSelected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return nextSelected.session.status === "idle" &&
      /Global memory recall completed/.test(nextSelected.messages.at(-1)?.contentText ?? "");
  });
  assert.equal(sawGlobalMemoryNote, true);
});

test("runtime injects global and agent durable memories across workspaces", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRootA = createTempDir("paopao-workspace-a-");
  const workspaceRootB = createTempDir("paopao-workspace-b-");
  const agentMemoryDir = path.join(dataRoot, "memory", "agent", "primary");
  const globalMemoryDir = path.join(dataRoot, "memory", "global");
  fs.mkdirSync(agentMemoryDir, { recursive: true });
  fs.mkdirSync(globalMemoryDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentMemoryDir, "search-style.md"),
    [
      "---",
      'title: "Primary Search Style"',
      'description: "Primary agent search guidance."',
      "type: strategy",
      "updatedAt: 2026-04-07T00:00:00.000Z",
      "---",
      "",
      "Primary agents should inspect durable tools before ad-hoc shell commands.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(agentMemoryDir, "MEMORY.md"),
    [
      "# Agent Memory: primary",
      "",
      "## Core",
      "- Primary Search Style: Primary agents should inspect durable tools before ad-hoc shell commands.",
      "",
      "## Memory Map",
      "- [Primary Search Style](search-style.md) - Primary agent search guidance.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(globalMemoryDir, "tool-policy.md"),
    [
      "---",
      'title: "Tool Policy"',
      'description: "Global runtime policy."',
      "type: strategy",
      "updatedAt: 2026-04-07T00:00:00.000Z",
      "---",
      "",
      "Global policy: prefer durable tools before ad-hoc shell commands.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(globalMemoryDir, "MEMORY.md"),
    [
      "# Global Memory",
      "",
      "## Core",
      "- Tool Policy: Global policy: prefer durable tools before ad-hoc shell commands.",
      "",
      "## Memory Map",
      "- [Tool Policy](tool-policy.md) - Global runtime policy.",
      ""
    ].join("\n"),
    "utf8"
  );

  let sawCrossWorkspaceMemories = false;
  const gateway = new ScriptedGateway((input) => {
    sawCrossWorkspaceMemories =
      hasSystemNote(input.prompt.queryMessages, "Agent durable memory manifest (primary)", "Primary Search Style") &&
      hasSystemNote(input.prompt.queryMessages, "Global durable memory manifest", "Tool Policy");

    return {
      plan: null,
      turnLabel: "cross-workspace-memory",
      finishReason: "stop",
      assistantText: "Cross-workspace memories were available.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Cross-workspace memories were available.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  runtime.openWorkspace(workspaceRootA);
  const openedB = runtime.openWorkspace(workspaceRootB);
  await runtime.sendMessage({
    workspaceId: openedB.workspace.id,
    sessionId: openedB.currentSession.id,
    content: "Apply the primary agent search style and the global tool policy."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: openedB.workspace.id,
      sessionId: openedB.currentSession.id
    });
    return selected.session.status === "idle";
  });

  assert.equal(sawCrossWorkspaceMemories, true);
  assert.match(
    fs.readFileSync(path.join(dataRoot, "memory", "global", "MEMORY.md"), "utf8"),
    /# Global Memory/
  );
  assert.match(
    fs.readFileSync(path.join(dataRoot, "memory", "global", "MEMORY.md"), "utf8"),
    /Tool Policy|durable tools/
  );
  assert.match(
    fs.readFileSync(path.join(dataRoot, "memory", "agent", "primary", "MEMORY.md"), "utf8"),
    /# Agent Memory: primary/
  );
  assert.match(
    fs.readFileSync(path.join(dataRoot, "memory", "agent", "primary", "MEMORY.md"), "utf8"),
    /Primary Search Style|durable tools/
  );
});

test("runtime runs LLM-assisted memory consolidation and records semantic operations", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const gateway = new ScriptedGateway((input) => {
    const assistantText = getAssistantText(input.prompt.queryMessages);
    if (!hasToolCall(input.prompt.queryMessages, "MemoryWrite")) {
      return {
        plan: createToolPlanFromInput(
          "MemoryWrite",
          {
            slug: "testing-workflow",
            title: "Testing Workflow",
            description: "How the repo runs tests.",
            content: "Run npm test for the main verification flow.",
            type: "fact",
            scope: "project"
          },
          { workspaceRoot }
        ),
        turnLabel: "write-memory-1",
        finishReason: "tool_calls",
        assistantText: "Writing the first memory.",
        toolCallId: "tool_memory_write_1",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Writing the first memory.",
            selectedToolName: "MemoryWrite",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    const writeCount = input.prompt.queryMessages.filter(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.tool_calls) &&
        message.tool_calls.some((toolCall) => toolCall.function.name === "MemoryWrite")
    ).length;
    if (writeCount < 2) {
      return {
        plan: createToolPlanFromInput(
          "MemoryWrite",
          {
            slug: "test-command-reference",
            title: "Test Command Reference",
            description: "Reference test command.",
            content: "Use npm test to run the default suite in this repo.",
            type: "reference",
            scope: "project"
          },
          { workspaceRoot }
        ),
        turnLabel: "write-memory-2",
        finishReason: "tool_calls",
        assistantText: "Writing the second memory.",
        toolCallId: "tool_memory_write_2",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Writing the second memory.",
            selectedToolName: "MemoryWrite",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    if (!hasToolCall(input.prompt.queryMessages, "MemoryConsolidate")) {
      return {
        plan: createToolPlanFromInput(
          "MemoryConsolidate",
          {
            scope: "project",
            force: true
          },
          { workspaceRoot }
        ),
        turnLabel: "memory-consolidate",
        finishReason: "tool_calls",
        assistantText: "Consolidating overlapping memory topics.",
        toolCallId: "tool_memory_consolidate",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Consolidating overlapping memory topics.",
            selectedToolName: "MemoryConsolidate",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "memory-consolidation-final",
      finishReason: "stop",
      assistantText: "Memory consolidation completed.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Memory consolidation completed.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  }, {
    textResponder: (input) => {
      if (input.purpose !== "memory_consolidation") {
        return null;
      }
      return JSON.stringify({
        proposals: [
          {
            action: "merge",
            sourceSlugs: ["testing-workflow", "test-command-reference"],
            targetSlug: "repo-testing-workflow",
            title: "Repo Testing Workflow",
            description: "Canonical test workflow for the repo.",
            type: "project",
            content: "Use npm test as the default verification command for this repository.",
            reason: "These two topics describe the same durable testing workflow."
          }
        ]
      });
    }
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Write and consolidate the testing memories."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const memoryDir = path.join(projectDirFromRoot(dataRoot, workspaceRoot), "memory");
  const mergedMemoryPath = path.join(memoryDir, "repo-testing-workflow.md");
  await waitFor(() => fs.existsSync(mergedMemoryPath));
  assert.match(fs.readFileSync(mergedMemoryPath, "utf8"), /default verification command/);
  assert.match(fs.readFileSync(mergedMemoryPath, "utf8"), /type: project/);
  assert.equal(fs.existsSync(path.join(memoryDir, "testing-workflow.md")), false);
  assert.equal(fs.existsSync(path.join(memoryDir, "test-command-reference.md")), false);
  const projectManifest = fs.readFileSync(path.join(memoryDir, "MEMORY.md"), "utf8");
  assert.match(projectManifest, /# Project Memory/);
  assert.doesNotMatch(projectManifest, /## Core/);
  assert.doesNotMatch(projectManifest, /## Memory Map/);
  assert.match(projectManifest, /\[Repo Testing Workflow\]\(repo-testing-workflow\.md\)/);
  const trashDir = path.join(memoryDir, ".trash");
  assert.ok(fs.readdirSync(trashDir).some((name) => name.includes("testing-workflow")));
  assert.ok(fs.readdirSync(trashDir).some((name) => name.includes("test-command-reference")));
  const logText = fs.readFileSync(path.join(memoryDir, "CONSOLIDATION_LOG.jsonl"), "utf8");
  assert.match(logText, /"action":"semantic_merge"/);
  assert.match(logText, /"action":"semantic_consolidation_completed"/);
});

test("runtime runs low-frequency memory dream using recent session memories", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const seenTextPurposes: Array<ModelTextGenerationPurpose | undefined> = [];
  const gateway = new ScriptedGateway((input) => ({
    plan: null,
    turnLabel: "dream-final",
    finishReason: "stop",
    assistantText: "Dream trigger session completed.",
    toolCallId: null,
    trace: {
      request: {} as any,
      response: {
        finishReason: "stop",
        assistantText: "Dream trigger session completed.",
        selectedToolName: null,
        selectedArgumentsJson: null,
        streamed: false
      }
    }
  }), {
    textResponder: (input) => {
      seenTextPurposes.push(input.purpose);
      if (input.purpose !== "memory_dream") {
        return null;
      }

      const userText = input.messages
        .filter((message) => message.role === "user" && typeof message.content === "string")
        .map((message) => message.content)
        .join("\n");
      assert.match(userText, /session memories/);
      assert.match(userText, /Earlier test workflow cleanup/);
      assert.match(userText, /Testing Workflow/);
      assert.match(userText, /Test Command Reference/);
      return JSON.stringify({
        proposals: [
          {
            action: "merge",
            sourceSlugs: ["testing-workflow", "test-command-reference"],
            targetSlug: "repo-testing-workflow",
            title: "Repo Testing Workflow",
            description: "Canonical test workflow for the repo.",
            type: "project",
            content: "Use npm test as the default verification command for this repository.",
            reason: "Recent session memories show these topics should be merged into one durable workflow note."
          }
        ]
      });
    }
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  const memoryDir = path.join(projectDir, "memory");
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(
    path.join(memoryDir, "testing-workflow.md"),
    [
      "---",
      'title: "Testing Workflow"',
      'description: "How the repo runs tests."',
      "type: fact",
      "updatedAt: 2026-04-10T00:00:00.000Z",
      "---",
      "",
      "Run npm test for the main verification flow.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(memoryDir, "test-command-reference.md"),
    [
      "---",
      'title: "Test Command Reference"',
      'description: "Reference test command."',
      "type: reference",
      "updatedAt: 2026-04-11T00:00:00.000Z",
      "---",
      "",
      "Use npm test to run the default suite in this repo.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(memoryDir, "MEMORY.md"),
    [
      "# Project Memory",
      "",
      "- [Testing Workflow](testing-workflow.md) - How the repo runs tests.",
      "- [Test Command Reference](test-command-reference.md) - Reference test command.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(memoryDir, "CONSOLIDATION_LOG.jsonl"),
    [
      { action: "create", slug: "testing-workflow", createdAt: "2026-04-10T00:00:00.000Z", scope: "project", agentType: null },
      { action: "update", slug: "testing-workflow", createdAt: "2026-04-10T01:00:00.000Z", scope: "project", agentType: null },
      { action: "create", slug: "test-command-reference", createdAt: "2026-04-11T00:00:00.000Z", scope: "project", agentType: null },
      { action: "update", slug: "test-command-reference", createdAt: "2026-04-11T01:00:00.000Z", scope: "project", agentType: null },
      { action: "update", slug: "testing-workflow", createdAt: "2026-04-12T00:00:00.000Z", scope: "project", agentType: null }
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8"
  );

  const seededSessionId = "session_seed_dream";
  const seededSessionDir = path.join(projectDir, seededSessionId, "other");
  fs.mkdirSync(seededSessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(seededSessionDir, "session.json"),
    JSON.stringify({
      id: seededSessionId,
      workspaceId: opened.workspace.id,
      title: "Earlier test workflow cleanup",
      titleSource: "auto",
      kind: "primary",
      status: "idle",
      parentSessionId: null,
      taskId: null,
      latestUserPrompt: "Please clean up the test workflow memory.",
      latestPromptId: null,
      latestToolCallId: null,
      latestToolName: null,
      lastMessageAt: "2026-04-12T02:00:00.000Z",
      messageCount: 12,
      compactedMessageCount: 0,
      contextUsage: null,
      createdAt: "2026-04-12T01:00:00.000Z",
      updatedAt: "2026-04-12T02:00:00.000Z"
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(seededSessionDir, "session-memory.md"),
    [
      "# Session Title",
      "Earlier test workflow cleanup",
      "",
      "# Current State",
      "- Testing workflow notes still duplicate the same npm test guidance.",
      "",
      "# Task Specification",
      "- Merge overlapping test workflow memories into one durable note.",
      "",
      "# Files and Functions",
      "- MEMORY.md",
      "",
      "# Active Skills",
      "- None yet.",
      "",
      "# Workflow",
      "- Reviewed durable testing notes and compared their overlap.",
      "",
      "# Errors and Corrections",
      "- None yet.",
      "",
      "# Open Questions",
      "- None yet.",
      "",
      "# Worklog",
      "- Both notes point to the same npm test verification command."
    ].join("\n"),
    "utf8"
  );

  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Please wrap up."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const mergedPath = path.join(memoryDir, "repo-testing-workflow.md");
  await waitFor(() => fs.existsSync(mergedPath));
  assert.match(fs.readFileSync(mergedPath, "utf8"), /default verification command/);
  assert.match(fs.readFileSync(mergedPath, "utf8"), /type: project/);
  assert.equal(fs.existsSync(path.join(memoryDir, "testing-workflow.md")), false);
  assert.equal(fs.existsSync(path.join(memoryDir, "test-command-reference.md")), false);
  assert.ok(seenTextPurposes.includes("memory_dream"));
  const logText = fs.readFileSync(path.join(memoryDir, "CONSOLIDATION_LOG.jsonl"), "utf8");
  assert.match(logText, /"action":"semantic_merge"/);
  assert.match(logText, /"source":"dream"/);
  assert.match(logText, /"action":"dream_completed"/);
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
      "user:error",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:text"
    ]
  );
  assert.equal(selected.messages[7]?.contentJson?.skipped, true);
  assert.equal(selected.messages[7]?.contentJson?.toolCallId, "tool_glob_block_native");
  assert.match(selected.messages[7]?.contentText ?? "", /Skipped Glob/);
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
  const toolError = findTranscriptToolMessage(selected.messages, "error");
  assert.ok(toolError);
  assert.equal(toolError?.contentJson?.code, "file_not_read");
  assert.match(toolError?.contentText ?? "", /fully read/);
  assert.match(toolError?.contentText ?? "", /No previous Read result/);
});

test("runtime records truncated tool arguments as a retryable tool failure and lets the model retry", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "demo.html");
  let turnCount = 0;

  const gateway = new ScriptedGateway((input) => {
    turnCount += 1;
    if (turnCount === 1) {
      assert.match(input.prompt.systemPrompt, /Large Write Safety/);
      return {
        plan: null,
        plans: [],
        turnLabel: "truncated-write",
        finishReason: "length",
        assistantText: "I will create the file.",
        toolCallId: "tool_truncated",
        toolCalls: [
          {
            id: "tool_truncated",
            name: "Write",
            argumentsJson: `{"file_path":"${targetFile.replace(/\\/g, "\\\\")}","content":"<html>`
          }
        ],
        blocks: [
          {
            type: "text",
            text: "I will create the file."
          },
          {
            type: "tool_call",
            toolCallIndex: 0,
            toolCallId: "tool_truncated",
            toolName: "Write",
            argumentsJson: `{"file_path":"${targetFile.replace(/\\/g, "\\\\")}","content":"<html>`
          }
        ],
        toolCallRecoveries: [
          {
            toolCallIndex: 0,
            toolCallId: "tool_truncated",
            toolName: "Write",
            argumentsJson: `{"file_path":"${targetFile.replace(/\\/g, "\\\\")}","content":"<html>`,
            errorCode: "incomplete_tool_arguments",
            retryable: true,
            finishReason: "length",
            errorText:
              "Tool call for Write could not be executed because its JSON arguments were truncated when the model hit the output length limit. Re-issue the same tool call with complete JSON arguments."
          }
        ],
        trace: {
          request: {} as any,
          response: {
            finishReason: "length",
            assistantText: "I will create the file.",
            selectedToolName: "Write",
            selectedArgumentsJson: null,
            streamed: true
          }
        }
      };
    }

    if (turnCount === 2) {
      const toolMessages = input.prompt.queryMessages.filter((message) => message.role === "tool");
      assert.ok(
        toolMessages.some(
          (message) =>
            message.content.includes("truncated") &&
            message.content.includes("complete JSON arguments")
        )
      );
      assert.ok(hasToolCall(input.prompt.queryMessages, "Write"));
      return {
        plan: createToolPlanFromInput(
          "Write",
          {
            file_path: targetFile,
            content: "<html><body>ok</body></html>"
          },
          { workspaceRoot }
        ),
        turnLabel: "retry-write",
        finishReason: "tool_calls",
        assistantText: "Retrying with a smaller complete write.",
        toolCallId: "tool_retry",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Retrying with a smaller complete write.",
            selectedToolName: "Write",
            selectedArgumentsJson: JSON.stringify({
              file_path: targetFile,
              content: "<html><body>ok</body></html>"
            }),
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "after-retry",
      finishReason: "stop",
      assistantText: "Done.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Done.",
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
    content: "Create a demo HTML file."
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
  const toolError = selected.messages.find(
    (message) =>
      message.kind === "error" &&
      getTranscriptMessageMetadata(message)?.code === "incomplete_tool_arguments"
  );

  assert.ok(toolError);
  assert.match(toolError?.contentText ?? "", /truncated/i);
  assert.equal(fs.readFileSync(targetFile, "utf8"), "<html><body>ok</body></html>");
});

test("runtime feeds tool planning failures back to the model and skips later tool calls in the same turn", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "notes.txt");
  let turnCount = 0;

  const gateway = new ScriptedGateway((input) => {
    turnCount += 1;
    if (turnCount === 1) {
      const retryableWritePlan = createToolPlanFromInput(
        "Write",
        {
          file_path: targetFile,
          content: "should-not-run"
        },
        { workspaceRoot }
      );
      return {
        plan: null,
        plans: [],
        plannedToolCalls: [
          {
            toolCallIndex: 1,
            plan: retryableWritePlan
          }
        ],
        turnLabel: "invalid-first-tool",
        finishReason: "tool_calls",
        assistantText: "I will read a file and then write a note.",
        toolCallId: "tool_bad_read",
        toolCalls: [
          {
            id: "tool_bad_read",
            name: "Read",
            argumentsJson: JSON.stringify({ file_path: path.resolve("/tmp/outside.txt") })
          },
          {
            id: "tool_write_after_failure",
            name: "Write",
            argumentsJson: JSON.stringify({
              file_path: targetFile,
              content: "should-not-run"
            })
          }
        ],
        blocks: [
          {
            type: "text",
            text: "I will read a file and then write a note."
          },
          {
            type: "tool_call",
            toolCallIndex: 0,
            toolCallId: "tool_bad_read",
            toolName: "Read",
            argumentsJson: JSON.stringify({ file_path: path.resolve("/tmp/outside.txt") })
          },
          {
            type: "tool_call",
            toolCallIndex: 1,
            toolCallId: "tool_write_after_failure",
            toolName: "Write",
            argumentsJson: JSON.stringify({
              file_path: targetFile,
              content: "should-not-run"
            })
          }
        ],
        toolCallRecoveries: [
          {
            toolCallIndex: 0,
            toolCallId: "tool_bad_read",
            toolName: "Read",
            argumentsJson: JSON.stringify({ file_path: path.resolve("/tmp/outside.txt") }),
            errorCode: "tool_argument_normalization_failed",
            retryable: true,
            finishReason: "tool_calls",
            errorText:
              "Tool call for Read could not be executed because its arguments were not valid for this runtime."
          }
        ],
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "I will read a file and then write a note.",
            selectedToolName: "Read",
            selectedArgumentsJson: null,
            plannedToolCalls: [
              {
                toolCallIndex: 1,
                plan: retryableWritePlan
              }
            ],
            streamed: true
          }
        }
      };
    }

    if (turnCount === 2) {
      const toolMessages = input.prompt.queryMessages.filter((message) => message.role === "tool");
      assert.ok(
        toolMessages.some(
          (message) =>
            message.content.includes("not valid for this runtime") ||
            message.content.includes("corrected arguments")
        )
      );
      assert.ok(
        toolMessages.some((message) => message.content.includes("Skipped Write"))
      );
      return {
        plan: createToolPlanFromInput(
          "Write",
          {
            file_path: targetFile,
            content: "recovered"
          },
          { workspaceRoot }
        ),
        turnLabel: "retry-after-planning-failure",
        finishReason: "tool_calls",
        assistantText: "Retrying with a valid write only.",
        toolCallId: "tool_valid_write",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Retrying with a valid write only.",
            selectedToolName: "Write",
            selectedArgumentsJson: JSON.stringify({
              file_path: targetFile,
              content: "recovered"
            }),
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "done",
      finishReason: "stop",
      assistantText: "Done.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Done.",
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
    content: "Inspect a file and leave a note."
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

  const planningError = selected.messages.find(
    (message) =>
      message.kind === "error" &&
      getTranscriptMessageMetadata(message)?.code === "tool_argument_normalization_failed"
  );
  const skippedWrite = selected.messages.find(
    (message) => message.kind === "tool_result" && message.contentText.includes("Skipped Write")
  );

  assert.ok(planningError);
  assert.ok(skippedWrite);
  assert.equal(fs.readFileSync(targetFile, "utf8"), "recovered");
});

test("runtime executes consecutive concurrency-safe read-only tools in parallel", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const urls = ["https://example.test/a", "https://example.test/b"];
  let activeFetches = 0;
  let maxActiveFetches = 0;
  const fetchedUrls: string[] = [];
  let turnCount = 0;

  const webFetchService = {
    getManifest() {
      return {
        name: "web.fetch",
        description: "test web fetch service",
        provider: "test",
        input_schema: {},
        tags: ["test"],
        session: {
          mode: "stateless" as const,
          session_type: null
        }
      };
    },
    async fetch(input: { url: string }) {
      activeFetches += 1;
      maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
      fetchedUrls.push(input.url);
      await wait(120);
      activeFetches -= 1;
      return {
        data: {
          url: input.url,
          final_url: input.url,
          title: `Page ${input.url.at(-1)}`,
          excerpt: null,
          content_markdown: `# Page\n\nFetched ${input.url}`,
          content_text: `Fetched ${input.url}`,
          section_titles: [],
          content_type: "text/html",
          status_code: 200,
          word_count: 3
        },
        meta: {
          capability: "web.fetch" as const,
          provider: "test",
          duration_ms: 120,
          fallback_used: false
        }
      };
    }
  };

  const gateway = new ScriptedGateway(() => {
    turnCount += 1;
    if (turnCount === 1) {
      const plannedToolCalls = urls.map((url, index) => ({
        toolCallIndex: index,
        plan: createToolPlanFromInput(
          "WebFetch",
          {
            url,
            extraction_mode: "article"
          },
          { workspaceRoot }
        )
      }));

      return {
        plan: null,
        plannedToolCalls,
        turnLabel: "parallel-web-fetches",
        finishReason: "tool_calls",
        assistantText: "Fetching both pages.",
        toolCallId: "tool_fetch_a",
        toolCalls: urls.map((url, index) => ({
          id: `tool_fetch_${index}`,
          name: "WebFetch",
          argumentsJson: JSON.stringify({
            url,
            extraction_mode: "article"
          })
        })),
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Fetching both pages.",
            selectedToolName: "WebFetch",
            selectedArgumentsJson: null,
            plannedToolCalls,
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "parallel-fetches-done",
      finishReason: "stop",
      assistantText: "Both pages fetched.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Both pages fetched.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({
    dataRoot,
    modelGateway: gateway,
    webFetchService
  });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Fetch both pages."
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
  assert.deepEqual(fetchedUrls.sort(), urls);
  assert.equal(maxActiveFetches, 2);
  assert.equal(findTranscriptToolMessages(selected.messages, "tool_result", ["WebFetch"]).length, 2);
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
    (message) => message.kind === "tool_result" && getTranscriptToolName(message) === "Read"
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

  const toolError = findTranscriptToolMessage(selected.messages, "error");
  assert.ok(toolError);
  assert.equal(toolError?.contentJson?.code, "file_not_read");
  assert.match(toolError?.contentText ?? "", /Last Read covered 1\/3 lines/);
});

test("Read supports explicit full-file mode with read_all", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "notes.txt");
  fs.writeFileSync(targetFile, "line 1\nline 2\nline 3", "utf8");

  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Read")) {
      return {
        plan: createToolPlanFromInput("Read", { file_path: targetFile, read_all: true }, { workspaceRoot }),
        turnLabel: "read-all",
        finishReason: "tool_calls",
        assistantText: "Reading the full file explicitly.",
        toolCallId: "tool_read_all",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Reading the full file explicitly.",
            selectedToolName: "Read",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "after-read-all",
      finishReason: "stop",
      assistantText: "The file has been read fully.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "The file has been read fully.",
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
    content: "Please inspect the full file contents."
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
    (message) => message.kind === "tool_result" && getTranscriptToolName(message) === "Read"
  );
  assert.ok(readResult);
  const readPayload = readResult.contentJson as
    | {
        llmContent?: {
          file?: {
            num_lines?: number;
            total_lines?: number;
            read_mode?: string;
            is_full_file?: boolean;
          };
        };
      }
    | null
    | undefined;
  assert.equal(readPayload?.llmContent?.file?.num_lines, 3);
  assert.equal(readPayload?.llmContent?.file?.total_lines, 3);
  assert.equal(readPayload?.llmContent?.file?.read_mode, "full_file");
  assert.equal(readPayload?.llmContent?.file?.is_full_file, true);
});

test("Write reports the last read progress when a partial preview is not enough", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const targetFile = path.join(workspaceRoot, "notes.txt");
  fs.writeFileSync(targetFile, "line 1\nline 2\nline 3", "utf8");

  const gateway = new ScriptedGateway((input) => {
    if (!hasToolCall(input.prompt.queryMessages, "Read")) {
      return {
        plan: createToolPlanFromInput("Read", { file_path: targetFile, limit: 2 }, { workspaceRoot }),
        turnLabel: "preview-before-write",
        finishReason: "tool_calls",
        assistantText: "Previewing the file first.",
        toolCallId: "tool_preview_before_write",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Previewing the file first.",
            selectedToolName: "Read",
            selectedArgumentsJson: "{}",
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
            content: "line 1\nline 2\nline 3\nline 4"
          },
          { workspaceRoot }
        ),
        turnLabel: "write-after-partial-read",
        finishReason: "tool_calls",
        assistantText: "Overwriting after a preview read.",
        toolCallId: "tool_write_after_partial_read",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Overwriting after a preview read.",
            selectedToolName: "Write",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "after-partial-write-error",
      finishReason: "stop",
      assistantText: "I need a full read before overwriting the file.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "I need a full read before overwriting the file.",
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
    content: "Preview then overwrite the file."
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
  const toolError = findTranscriptToolMessage(selected.messages, "error");
  assert.ok(toolError);
  assert.equal(toolError?.contentJson?.code, "write_requires_full_read");
  assert.match(toolError?.contentText ?? "", /Last Read covered 2\/3 lines/);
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
  const toolError = findTranscriptToolMessage(selected.messages, "error");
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
  const toolError = findTranscriptToolMessage(selected.messages, "error");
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
  const recoveredToolResult = selected.messages.find(
    (message) => message.kind === "error" && /Recovered missing tool result/.test(message.contentText)
  );
  assert.ok(recoveredToolResult);
  assert.ok(
    selected.messages.some((message) => /resumed the session/.test(message.contentText)) ||
    selected.messages.at(-1)?.id === recoveredToolResult.id
  );
  assert.equal(selected.messages[0]?.parentMessageId, null);
  const recoveredToolUse = findTranscriptToolMessage(selected.messages, "tool_use", "Write");
  assert.ok(recoveredToolUse);
  assert.equal(recoveredToolUse?.parentMessageId, "msg1");
  assert.equal(recoveredToolResult?.parentMessageId, "msg2");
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
  const sessionMemoryCalls: Array<{
    sessionId?: string | null;
    purpose?: ModelTextGenerationPurpose;
    includesProjectMemoryManifest: boolean;
    includesAgentMemoryManifest: boolean;
    includesGlobalMemoryManifest: boolean;
  }> = [];
  const memoryDir = path.join(projectDirFromRoot(dataRoot, workspaceRoot), "memory");
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(path.join(dataRoot, "memory", "agent", "primary"), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, "memory", "global"), { recursive: true });
  fs.writeFileSync(
    path.join(dataRoot, "memory", "agent", "primary", "MEMORY.md"),
    "# Agent Memory: primary\n\n## Core\n- Primary coding agent: Resume interrupted work from durable state.\n\n## Memory Map\n- [Primary Coding Agent](primary-coding-agent.md) - Resume interrupted work from durable state.\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dataRoot, "memory", "global", "MEMORY.md"),
    "# Global Memory\n\n## Core\n- Global defaults: Prefer durable memories over transient guesses.\n\n## Memory Map\n- [Global Defaults](global-defaults.md) - Prefer durable memories over transient guesses.\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(memoryDir, "MEMORY.md"),
    [
      "# Project Memory",
      "",
      "- [Repo Convention](repo-convention.md) - Durable project guidance. Read when touching project workflow again.",
      ""
    ].join("\n"),
    "utf8"
  );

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
      textResponder: (input) => {
        if (
          input.messages.some(
            (message) =>
              message.role === "user" &&
              typeof message.content === "string" &&
              (
                message.content.includes("请更新 session memory") ||
                message.content.includes("现在返回更新后的 session memory")
              )
          )
        ) {
          sessionMemoryCalls.push({
            sessionId: input.sessionId,
            purpose: input.purpose,
            includesAgentMemoryManifest: hasSystemNote(
              input.messages,
              "Agent durable memory manifest (primary)",
              "# Agent Memory: primary"
            ),
            includesGlobalMemoryManifest: hasSystemNote(
              input.messages,
              "Global durable memory manifest",
              "# Global Memory"
            ),
            includesProjectMemoryManifest:
              hasSystemNote(
                input.messages,
                "Project durable memory manifest",
                "# Project Memory",
                "[Repo Convention](repo-convention.md)"
              ) ||
              input.messages.some(
                (message) =>
                  message.role === "user" &&
                  typeof message.content === "string" &&
                  message.content.includes("项目 memory manifest（MEMORY.md）：") &&
                  message.content.includes("# Project Memory") &&
                  message.content.includes("[Repo Convention](repo-convention.md)")
              )
          });
          return [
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
          ].join("\n");
        }

        return "Legacy compact summary should not be used when session memory is available.";
      },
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
  assert.match(compaction.summaryText, /Session memory 摘要：[\s\S]*Session memory captured completed earlier requests/);
  assert.doesNotMatch(compaction.summaryText, /Legacy compact summary/);
  assert.ok(compaction.structuredSummary.facts.length > 0);
  assert.ok(compaction.structuredSummary.completedActions.length >= 0);
  const sessionMemory = fs.readFileSync(
    path.join(projectDirFromRoot(dataRoot, workspaceRoot), sessionId, "other", "session-memory.md"),
    "utf8"
  );
  assert.match(sessionMemory, /paopao-session-memory/);
  assert.match(sessionMemory, /Session memory captured completed earlier requests/);
  assert.ok(sessionMemoryCalls.length >= 1);
  assert.ok(sessionMemoryCalls.some((call) => call.purpose === "session_memory"));
  assert.ok(
    sessionMemoryCalls.some(
      (call) =>
        call.includesAgentMemoryManifest ||
        call.includesGlobalMemoryManifest ||
        call.includesProjectMemoryManifest
    )
  );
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
    const isSidechain = input.prompt.systemPrompt.includes("你是一个被委派的通用软件工程 agent");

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

  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  const taskDir = path.join(projectDir, opened.currentSession.id, "other", "tasks");
  assert.ok(fs.existsSync(taskDir));
  const taskFiles = fs.readdirSync(taskDir);
  assert.ok(taskFiles.length > 0);

  const task = taskFiles
    .map((fileName) =>
      JSON.parse(
        fs.readFileSync(
          path.join(taskDir, fileName),
          "utf8"
        )
      )
    )
    .find(
      (entry) =>
        entry.kind === "subagent" &&
        (
          entry.title === "Inspect module" ||
          String(entry.input ?? "").includes("Inspect the module and summarize the result.")
        )
    );
  assert.ok(task);
  assert.equal(task.status, "completed");
  assert.equal(Array.isArray(task.plan) && task.plan.length > 0, true);
  assert.ok(task.childSessionId);
  const sidechainSession = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: task.childSessionId
  }).session;
  assert.ok(sidechainSession);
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
  const sidechainMainTranscriptPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    `${sidechainSession!.id}-session.jsonl`
  );
  const subagentMetadataPath = subagentTranscriptPath.replace(/\.jsonl$/, ".meta.json");
  assert.ok(fs.existsSync(subagentTranscriptPath) || fs.existsSync(sidechainMainTranscriptPath));
  assert.ok(fs.existsSync(subagentMetadataPath));
  const subagentMetadata = JSON.parse(fs.readFileSync(subagentMetadataPath, "utf8"));
  assert.equal(subagentMetadata.agentType, "general-purpose");
  assert.equal(subagentMetadata.description, "Inspect the module and summarize the result.");
  assert.equal(subagentMetadata.status, "completed");
  assert.equal(subagentMetadata.summary, "Sidechain finished by inspecting the delegated task.");
  assert.ok(typeof subagentMetadata.startedAt === "string");
  assert.ok(typeof subagentMetadata.completedAt === "string");
  assert.ok(subagentMetadata.allowedTools.includes("Write"));
  assert.ok(sidechainSelected.messages.every((message) => message.isSidechain === true));
  const sidechainPromptIds = new Set(sidechainSelected.messages.map((message) => message.promptId));
  assert.equal(sidechainPromptIds.size, 1);
  assert.ok(sidechainSelected.messages.every((message) => message.taskId === task.id));
});

test("runtime applies subagent agent type prompt, memory scope, and tool filtering", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const forbiddenFile = path.join(workspaceRoot, "explorer-should-not-write.txt");
  const projectDir = projectDirFromRoot(dataRoot, workspaceRoot);
  const explorerMemoryDir = path.join(dataRoot, "memory", "agent", "explorer");
  let sawExplorerPrompt = false;

  const gateway = new ScriptedGateway((input) => {
    if (isMemoryExtractionTurn(input.prompt.queryMessages)) {
      const promptText = input.prompt.queryMessages
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      if (promptText.includes("target: agent:explorer")) {
        if (!hasToolCall(input.prompt.queryMessages, "Write")) {
          const topicPlan = createToolPlanFromInput(
            "Write",
            {
              file_path: "explorer-scope-rules.md",
              content: [
                "---",
                'title: "Explorer Scope Rules"',
                'description: "Explorer agents inspect code and report findings without writing."',
                "type: strategy",
                "---",
                "",
                "Explorer agents inspect code and report findings without writing.",
                "",
                "- Start with Grep before opening broad files when exploring a codebase.",
                "- Avoid direct writes unless explicitly delegated."
              ].join("\n")
            },
            { workspaceRoot: explorerMemoryDir }
          );
          const manifestPlan = createToolPlanFromInput(
            "Write",
            {
              file_path: "MEMORY.md",
              content: [
                "# Agent Memory: explorer",
                "",
                "## Core",
                "- Explorer Scope Rules: Explorer agents inspect code and report findings without writing.",
                "",
                "## Memory Map",
                "- [Explorer Search Style](search-style.md) - Explorer search guidance.",
                "- [Explorer Scope Rules](explorer-scope-rules.md) - Explorer agents inspect code and report findings without writing.",
                ""
              ].join("\n")
            },
            { workspaceRoot: explorerMemoryDir }
          );
          return {
            plan: null,
            plans: [topicPlan, manifestPlan],
            turnLabel: "explorer-memory-extractor-write",
            finishReason: "tool_calls",
            assistantText: "Writing durable explorer memory.",
            toolCallId: "tool_explorer_memory_write",
            toolCalls: [
              {
                id: "tool_explorer_memory_topic",
                name: "Write",
                argumentsJson: JSON.stringify(topicPlan.input)
              },
              {
                id: "tool_explorer_memory_manifest",
                name: "Write",
                argumentsJson: JSON.stringify(manifestPlan.input)
              }
            ],
            trace: {
              request: {} as any,
              response: {
                finishReason: "tool_calls",
                assistantText: "Writing durable explorer memory.",
                selectedToolName: "Write",
                selectedArgumentsJson: topicPlan.inputJson,
                streamed: false
              }
            }
          };
        }

        return {
          plan: null,
          turnLabel: "explorer-memory-extractor-final",
          finishReason: "stop",
          assistantText: "Explorer durable memory updated.",
          toolCallId: null,
          trace: {
            request: {} as any,
            response: {
              finishReason: "stop",
              assistantText: "Explorer durable memory updated.",
              selectedToolName: null,
              selectedArgumentsJson: null,
              streamed: false
            }
          }
        };
      }

      return buildNoopDecision();
    }

    const assistantText = getAssistantText(input.prompt.queryMessages);
    const combinedSystemPrompt = [
      input.prompt.systemPrompt,
      ...getSystemMessages(input.prompt.queryMessages)
    ].join("\n");
    const isExplorerSidechain =
      combinedSystemPrompt.includes("你是一个只读的代码探索 agent") ||
      combinedSystemPrompt.includes("Agent 类型：explorer。");

    if (isExplorerSidechain) {
      sawExplorerPrompt =
        (
          combinedSystemPrompt.includes("你是一个只读的代码探索 agent") ||
          combinedSystemPrompt.includes("Agent 类型：explorer。")
        ) &&
        input.prompt.availableToolNames.includes("Read") &&
        !input.prompt.availableToolNames.includes("Write") &&
        (
          hasSystemNote(
            input.prompt.queryMessages,
            "Agent durable memory manifest (explorer)",
            "Explorer Search Style"
          ) ||
          combinedSystemPrompt.includes("Explorer Search Style")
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
  },
  {
    allowUnhandledMemoryExtractionTurns: true,
    textResponder: (input) => {
      const systemPrompt = getSystemMessages(input.messages).join("\n");
      const promptText = input.messages
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      if (
        !systemPrompt.includes("agent:explorer") &&
        !systemPrompt.includes("Agent 类型：explorer。") &&
        !systemPrompt.includes("Agent durable memory manifest (explorer)") &&
        !promptText.includes("target: agent:explorer") &&
        !promptText.includes("# Agent Memory: explorer")
      ) {
        return null;
      }

      return JSON.stringify({
        proposals: [
          {
            action: "create",
            type: "strategy",
            slug: "explorer-scope-rules",
            title: "Explorer Scope Rules",
            description: "Explorer agents inspect code and report findings without writing.",
            content: [
              "Explorer agents inspect code and report findings without writing.",
              "",
              "- Start with Grep before opening broad files when exploring a codebase.",
              "- Avoid direct writes unless explicitly delegated."
            ].join("\n"),
            reason: "Durable guidance for explorer-style subagents."
          }
        ]
      });
    }
  }
  );

  fs.mkdirSync(explorerMemoryDir, { recursive: true });
  fs.writeFileSync(
    path.join(explorerMemoryDir, "search-style.md"),
    [
      "---",
      'title: "Explorer Search Style"',
      'description: "Explorer search guidance."',
      "type: strategy",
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
    [
      "# Agent Memory: explorer",
      "",
      "## Core",
      "- Explorer Search Style: Explorer agents prefer grep before broad reads.",
      "",
      "## Memory Map",
      "- [Explorer Search Style](search-style.md) - Explorer search guidance.",
      ""
    ].join("\n"),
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
  const explorerTaskDir = path.join(projectDir, opened.currentSession.id, "other", "tasks");
  const explorerTask = fs.readdirSync(explorerTaskDir)
    .map((fileName) => JSON.parse(fs.readFileSync(path.join(explorerTaskDir, fileName), "utf8")))
    .find(
      (entry) =>
        entry.kind === "subagent" &&
        (
          entry.title === "Explore module" ||
          String(entry.input ?? "").includes("Explore the module and summarize findings.")
        )
    );
  assert.ok(explorerTask?.childSessionId);
  const sidechainSession = selected.sessions.find((session) => session.id === explorerTask.childSessionId);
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
  assert.equal(subagentMetadata.status, "completed");
  assert.equal(subagentMetadata.summary, "Explorer reported findings without writing.");
  assert.ok(typeof subagentMetadata.startedAt === "string");
  assert.ok(typeof subagentMetadata.completedAt === "string");
  assert.equal(subagentMetadata.allowedTools.includes("Read"), true);
  assert.equal(subagentMetadata.allowedTools.includes("Write"), false);

  const sidechainSelected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: sidechainSession!.id
  });
  const toolError = sidechainSelected.messages.find(
    (message) => message.kind === "error"
  );
  assert.equal(toolError?.contentJson?.code, "tool_not_allowed");
  assert.match(toolError?.contentText ?? "", /not available to explorer agents/);

  const extractedExplorerMemory = path.join(dataRoot, "memory", "agent", "explorer", "MEMORY.md");
  const extractedExplorerTopic = path.join(
    dataRoot,
    "memory",
    "agent",
    "explorer",
    "explorer-scope-rules.md"
  );
  await waitFor(() => fs.existsSync(extractedExplorerTopic));
  assert.match(fs.readFileSync(extractedExplorerMemory, "utf8"), /# Agent Memory: explorer/);
  assert.match(
    fs.readFileSync(extractedExplorerTopic, "utf8"),
    /Explorer agents inspect code and report findings without writing/
  );
});

test("runtime supports subagent context mode, structured handoff, and background task reads", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const workerFile = path.join(workspaceRoot, "background-worker.txt");
  let sawRecentContext = false;

  const gateway = new ScriptedGateway((input) => {
    const latestUserMsg = [...input.prompt.queryMessages]
      .reverse()
      .find((message) => message.role === "user");
    const latestUserMessage: string =
      typeof latestUserMsg?.content === "string" ? latestUserMsg.content : "";
    const assistantText = getAssistantText(input.prompt.queryMessages);
    const isWorkerSidechain = input.prompt.systemPrompt.includes("你是一个被委派的实现型 worker");

    if (isWorkerSidechain) {
      sawRecentContext =
        input.prompt.queryMessages.some(
          (message) =>
            message.role === "system" &&
            typeof message.content === "string" &&
            message.content.includes("上下文模式：recent") &&
            message.content.includes("## 委派 Briefing") &&
            message.content.includes("reason: Keep the main session free for user-facing coordination.") &&
            message.content.includes("expected_output: Return a concise inspection handoff.") &&
            message.content.includes("- Write the inspection result to a file.") &&
            message.content.includes("## 父 Session 最近的 transcript 摘录") &&
            message.content.includes("Use a background worker to inspect the module")
        );

      if (!hasToolCall(input.prompt.queryMessages, "Write")) {
        return {
          plan: createToolPlanFromInput(
            "Write",
            {
              file_path: workerFile,
              content: "background worker wrote this file\n"
            },
            { workspaceRoot }
          ),
          turnLabel: "worker-write",
          finishReason: "tool_calls",
          assistantText: "Worker is writing an inspection file.",
          toolCallId: "tool_worker_write",
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Worker is writing an inspection file.",
              selectedToolName: "Write",
              selectedArgumentsJson: "{}",
              streamed: false
            }
          }
        };
      }

      if (!hasToolCall(input.prompt.queryMessages, "Bash")) {
        return {
          plan: createToolPlanFromInput(
            "Bash",
            {
              command: "echo typecheck"
            },
            { workspaceRoot }
          ),
          turnLabel: "worker-verify",
          finishReason: "tool_calls",
          assistantText: "Worker is running a verification command.",
          toolCallId: "tool_worker_verify",
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Worker is running a verification command.",
              selectedToolName: "Bash",
              selectedArgumentsJson: "{}",
              streamed: false
            }
          }
        };
      }

      return {
        plan: null,
        turnLabel: "worker-final",
        finishReason: "stop",
        assistantText: "Worker finished the background task.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Worker finished the background task.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    if (
      latestUserMessage.includes("Check the worker background task") &&
      !hasToolCall(input.prompt.queryMessages, "TaskRead")
    ) {
      const transcriptText = input.prompt.queryMessages
        .filter((message) => typeof message.content === "string")
        .map((message) => message.content)
        .join("\n");
      const taskIdMatch = transcriptText.match(/\btask_[A-Za-z0-9_-]+\b/);
      assert.ok(taskIdMatch, "expected a background task id in the transcript");
      return {
        plan: createToolPlanFromInput(
          "TaskRead",
          {
            task_id: taskIdMatch[0]
          },
          { workspaceRoot }
        ),
        turnLabel: "task-read",
        finishReason: "tool_calls",
        assistantText: "Reading the background worker task.",
        toolCallId: "tool_task_read",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Reading the background worker task.",
            selectedToolName: "TaskRead",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    if (!assistantText.includes("Dispatching the background worker.")) {
      return {
        plan: createToolPlanFromInput(
          "Subagent",
          {
            title: "Background inspection",
            prompt: "Inspect the module in the background and report back.",
            agent_type: "worker",
            context_mode: "recent",
            execution_mode: "background",
            reason: "Keep the main session free for user-facing coordination.",
            expected_output: "Return a concise inspection handoff.",
            acceptance_criteria: [
              "Write the inspection result to a file.",
              "Run one verification command."
            ]
          },
          { workspaceRoot }
        ),
        turnLabel: "spawn-background-worker",
        finishReason: "tool_calls",
        assistantText: "Dispatching the background worker.",
        toolCallId: "tool_background_subagent",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Dispatching the background worker.",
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
      assistantText:
        latestUserMessage.includes("Check the worker background task")
          ? "Reviewed the background worker handoff."
          : "Primary continued after dispatching the background worker.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText:
            latestUserMessage.includes("Check the worker background task")
              ? "Reviewed the background worker handoff."
              : "Primary continued after dispatching the background worker.",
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
    content: "Use a background worker to inspect the module."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  }, 10_000);

  const initialSelected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  let initialAppSnapshot = runtime.bootstrapApp();
  await waitFor(() => {
    initialAppSnapshot = runtime.bootstrapApp();
    return initialAppSnapshot.tasks.some(
      (candidate) =>
        candidate.kind === "subagent" &&
        candidate.subagent?.agentType === "worker" &&
        candidate.subagent?.executionMode === "background" &&
        candidate.sessionId === opened.currentSession.id &&
        Boolean(candidate.childSessionId)
    );
  }, 10_000);
  const backgroundTask = initialAppSnapshot.tasks.find(
    (candidate) =>
      candidate.kind === "subagent" &&
      candidate.subagent?.agentType === "worker" &&
      candidate.subagent?.executionMode === "background" &&
      candidate.sessionId === opened.currentSession.id &&
      Boolean(candidate.childSessionId)
  );
  assert.ok(backgroundTask?.id);
  assert.ok(backgroundTask?.childSessionId);

  const taskId = backgroundTask.id;
  const sidechainSessionId = backgroundTask.childSessionId;
  const taskPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    opened.currentSession.id,
    "other",
    "tasks",
    `${taskId}.json`
  );

  await waitFor(() => {
    if (!fs.existsSync(taskPath)) {
      return false;
    }
    const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
    return task.status === "completed";
  }, 10_000);

  const metadataPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    opened.currentSession.id,
    "subagents",
    `agent-${sidechainSessionId}.meta.json`
  );
  await waitFor(() => fs.existsSync(metadataPath), 10_000);
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  assert.equal(metadata.agentType, "worker");
  assert.equal(metadata.status, "completed");
  assert.equal(metadata.contextMode, "recent");
  assert.equal(metadata.executionMode, "background");
  assert.equal(metadata.summary, "Worker finished the background task.");
  assert.equal(metadata.handoff.agentType, "worker");
  assert.equal(metadata.handoff.status, "completed");
  assert.ok(metadata.handoff.toolsUsed.includes("Write"));
  assert.ok(metadata.handoff.toolsUsed.includes("Bash"));
  assert.ok(metadata.handoff.changedFiles.includes(workerFile));
  assert.ok(metadata.handoff.verification.includes("echo typecheck"));
  assert.equal(metadata.handoff.riskLevel, "low");
  assert.equal(sawRecentContext, true);
  assert.match(fs.readFileSync(workerFile, "utf8"), /background worker wrote this file/);
  const appSnapshot = runtime.bootstrapApp();
  const taskSnapshot = appSnapshot.tasks.find((task) => task.id === taskId);
  assert.equal(taskSnapshot?.subagent?.agentType, "worker");
  assert.equal(taskSnapshot?.subagent?.contextMode, "recent");
  assert.equal(taskSnapshot?.subagent?.executionMode, "background");
  assert.equal(
    taskSnapshot?.subagent?.reason,
    "Keep the main session free for user-facing coordination."
  );
  assert.equal(taskSnapshot?.subagent?.handoff?.riskLevel, "low");
  assert.ok(taskSnapshot?.subagent?.handoff?.changedFiles.includes(workerFile));
  const postBackgroundSelected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const backgroundCompletionNotification = postBackgroundSelected.messages.find(
    (message) =>
      message.role === "system" &&
      message.kind === "attachment" &&
      message.contentJson?.source === "subagent_completion"
  );
  assert.ok(backgroundCompletionNotification);
  assert.match(backgroundCompletionNotification?.contentText ?? "", /## Background Subagent Update/);
  assert.match(backgroundCompletionNotification?.contentText ?? "", /status: completed/);
  assert.match(backgroundCompletionNotification?.contentText ?? "", /summary: Worker finished the background task\./);

  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: `Check the worker background task ${taskId}.`
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  }, 10_000);

  const finalSelected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const taskReadResult = [...finalSelected.messages]
    .reverse()
    .find((message) => message.kind === "tool_result" && getTranscriptToolName(message) === "TaskRead");
  const taskReadPayload = taskReadResult?.contentJson as
    | {
        llmContent?: {
          task?: { status?: string; id?: string } | null;
          handoff?: { summary?: string; changedFiles?: string[]; riskLevel?: string } | null;
        } | null;
      }
    | undefined;
  assert.ok(taskReadResult);
  assert.match(taskReadResult?.contentText ?? "", /## Subagent Handoff/);
  assert.equal(taskReadPayload?.llmContent?.task?.id, taskId);
  assert.equal(taskReadPayload?.llmContent?.task?.status, "completed");
  assert.equal(taskReadPayload?.llmContent?.handoff?.summary, "Worker finished the background task.");
  assert.ok(taskReadPayload?.llmContent?.handoff?.changedFiles?.includes(workerFile));
  assert.equal(taskReadPayload?.llmContent?.handoff?.riskLevel, "low");
});

test("runtime cancels a running background subagent task cooperatively", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  let releaseWorker: (() => void) | undefined;
  const workerGate = new Promise<void>((resolve) => {
    releaseWorker = resolve;
  });

  const gateway = new ScriptedGateway(async (input) => {
    const latestUserMsg = [...input.prompt.queryMessages]
      .reverse()
      .find((message) => message.role === "user");
    const latestUserMessage: string =
      typeof latestUserMsg?.content === "string" ? latestUserMsg.content : "";
    const assistantText = getAssistantText(input.prompt.queryMessages);
    const isWorkerSidechain = input.prompt.systemPrompt.includes("你是一个被委派的实现型 worker");

    if (isWorkerSidechain) {
      await workerGate;
      return {
        plan: null,
        turnLabel: "worker-after-cancel",
        finishReason: "stop",
        assistantText: "Worker would have finished, but cancellation should win.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Worker would have finished, but cancellation should win.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    if (
      latestUserMessage.includes("Cancel the worker background task") &&
      !hasToolCall(input.prompt.queryMessages, "TaskCancel")
    ) {
      const transcriptText = input.prompt.queryMessages
        .filter((message) => typeof message.content === "string")
        .map((message) => message.content)
        .join("\n");
      const taskIdMatch = transcriptText.match(/\btask_[A-Za-z0-9_-]+\b/);
      assert.ok(taskIdMatch, "expected a background task id before cancellation");
      return {
        plan: createToolPlanFromInput(
          "TaskCancel",
          {
            task_id: taskIdMatch[0],
            reason: "Parent cancelled the background worker."
          },
          { workspaceRoot }
        ),
        turnLabel: "cancel-background-task",
        finishReason: "tool_calls",
        assistantText: "Cancelling the worker background task.",
        toolCallId: "tool_task_cancel",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Cancelling the worker background task.",
            selectedToolName: "TaskCancel",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    if (!assistantText.includes("Dispatching cancellable worker.")) {
      return {
        plan: createToolPlanFromInput(
          "Subagent",
          {
            title: "Cancellable worker",
            prompt: "Do long-running work in the background.",
            agent_type: "worker",
            execution_mode: "background"
          },
          { workspaceRoot }
        ),
        turnLabel: "spawn-cancellable-worker",
        finishReason: "tool_calls",
        assistantText: "Dispatching cancellable worker.",
        toolCallId: "tool_spawn_cancel_worker",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Dispatching cancellable worker.",
            selectedToolName: "Subagent",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "cancel-final",
      finishReason: "stop",
      assistantText:
        latestUserMessage.includes("Cancel the worker background task")
          ? "Cancellation request recorded."
          : "Worker dispatched.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText:
            latestUserMessage.includes("Cancel the worker background task")
              ? "Cancellation request recorded."
              : "Worker dispatched.",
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
    content: "Start a worker in the background."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  let startedSnapshot = runtime.bootstrapApp();
  await waitFor(() => {
    startedSnapshot = runtime.bootstrapApp();
    return startedSnapshot.tasks.some(
      (candidate) =>
        candidate.kind === "subagent" &&
        candidate.subagent?.agentType === "worker" &&
        candidate.subagent?.executionMode === "background" &&
        candidate.sessionId === opened.currentSession.id &&
        candidate.status === "running"
    );
  }, 10_000);
  const startedTask = startedSnapshot.tasks.find(
    (candidate) =>
      candidate.kind === "subagent" &&
      candidate.subagent?.agentType === "worker" &&
      candidate.subagent?.executionMode === "background" &&
      candidate.sessionId === opened.currentSession.id &&
      candidate.status === "running"
  );
  assert.ok(startedTask?.id);

  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: `Cancel the worker background task ${startedTask.id}.`
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle" &&
      /Cancellation request recorded/.test(selected.messages.at(-1)?.contentText ?? "");
  });

  releaseWorker?.();

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const subagentToolResult = findTranscriptToolMessage(selected.messages, "tool_result", "Subagent");
  const taskId = String((subagentToolResult?.contentJson as { llmContent?: { task_id?: string } | null } | undefined)?.llmContent?.task_id ?? "");
  assert.ok(taskId);

  const taskPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    opened.currentSession.id,
    "other",
    "tasks",
    `${taskId}.json`
  );
  await waitFor(() => {
    if (!fs.existsSync(taskPath)) {
      return false;
    }
    const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
    return task.status === "blocked";
  }, 10_000);

  const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  assert.equal(task.status, "blocked");
  assert.match(task.latestSummary, /Parent cancelled the background worker/);
  const metadataPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    opened.currentSession.id,
    "subagents",
    `agent-${task.childSessionId}.meta.json`
  );
  await waitFor(() => {
    if (!fs.existsSync(metadataPath)) {
      return false;
    }
    const nextMetadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
    return nextMetadata.status === "killed" && nextMetadata.handoff?.status === "cancelled";
  }, 10_000);
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  assert.equal(metadata.status, "killed");
  assert.equal(metadata.handoff.status, "cancelled");

  const sidechainSelected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: task.childSessionId
  });
  assert.match(sidechainSelected.messages.at(-1)?.contentText ?? "", /Parent cancelled the background worker/);
});

test("runtime aborts child subagents immediately when cancelling the parent session", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  let childSignalAborted = false;

  const gateway = new ScriptedGateway(async (input) => {
    const isWorkerSidechain = input.prompt.systemPrompt.includes("你是一个被委派的实现型 worker");
    if (isWorkerSidechain) {
      await new Promise<never>((_resolve, reject) => {
        if (input.signal?.aborted) {
          childSignalAborted = true;
          reject(input.signal.reason ?? new Error("child aborted"));
          return;
        }
        input.signal?.addEventListener(
          "abort",
          () => {
            childSignalAborted = true;
            reject(input.signal?.reason ?? new Error("child aborted"));
          },
          { once: true }
        );
      });
    }

    return {
      plan: createToolPlanFromInput(
        "Subagent",
        {
          title: "Synchronous cancellable worker",
          prompt: "Block until the parent session is cancelled.",
          agent_type: "worker",
          execution_mode: "sync"
        },
        { workspaceRoot }
      ),
      turnLabel: "spawn-sync-cancellable-worker",
      finishReason: "tool_calls",
      assistantText: "Starting a synchronous worker.",
      toolCallId: "tool_spawn_sync_cancel_worker",
      trace: {
        request: {} as any,
        response: {
          finishReason: "tool_calls",
          assistantText: "Starting a synchronous worker.",
          selectedToolName: "Subagent",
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
    content: "Start a synchronous worker that should be cancelled with the parent."
  });

  let taskId = "";
  let childSessionId = "";
  await waitFor(() => {
    const tasks = runtime.bootstrapApp().tasks;
    const task = tasks.find((candidate) => candidate.kind === "subagent");
    taskId = task?.id ?? "";
    childSessionId = task?.childSessionId ?? "";
    return Boolean(task && childSessionId && task.status === "running");
  }, 10_000);

  runtime.cancelSessionForApp({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    reason: "Parent stopped by user."
  });

  await waitFor(() => {
    const selectedParent = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    const selectedChild = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: childSessionId
    });
    const task = runtime.bootstrapApp().tasks.find((candidate) => candidate.id === taskId);
    return childSignalAborted &&
      selectedParent.session.status === "idle" &&
      selectedChild.session.status === "idle" &&
      task?.status === "blocked";
  }, 10_000);

  const selectedChild = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: childSessionId
  });
  const task = runtime.bootstrapApp().tasks.find((candidate) => candidate.id === taskId);
  assert.equal(childSignalAborted, true);
  assert.equal(task?.status, "blocked");
  assert.equal(task?.subagent?.lifecycleStatus, "killed");
  assert.match(selectedChild.messages.at(-1)?.contentText ?? "", /Parent stopped by user/);
});

test("runtime recovers a running background subagent after workspace reopen", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  let blockInitialWorker = true;

  const runtime1Gateway = new ScriptedGateway(async (input) => {
    const assistantText = getAssistantText(input.prompt.queryMessages);
    const isWorkerSidechain = input.prompt.systemPrompt.includes("你是一个被委派的实现型 worker");

    if (isWorkerSidechain && blockInitialWorker) {
      await new Promise(() => {});
    }

    if (!assistantText.includes("Dispatching recoverable worker.")) {
      return {
        plan: createToolPlanFromInput(
          "Subagent",
          {
            title: "Recoverable worker",
            prompt: "Do recoverable work in the background.",
            agent_type: "worker",
            execution_mode: "background"
          },
          { workspaceRoot }
        ),
        turnLabel: "spawn-recoverable-worker",
        finishReason: "tool_calls",
        assistantText: "Dispatching recoverable worker.",
        toolCallId: "tool_spawn_recoverable_worker",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Dispatching recoverable worker.",
            selectedToolName: "Subagent",
            selectedArgumentsJson: "{}",
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "runtime1-final",
      finishReason: "stop",
      assistantText: "Worker launched before recovery.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Worker launched before recovery.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime1 = createPaopaoRuntime({ dataRoot, modelGateway: runtime1Gateway });
  const opened1 = runtime1.openWorkspace(workspaceRoot);
  await runtime1.sendMessage({
    workspaceId: opened1.workspace.id,
    sessionId: opened1.currentSession.id,
    content: "Start a recoverable worker in the background."
  });

  await waitFor(async () => {
    const selected = runtime1.selectSession({
      workspaceId: opened1.workspace.id,
      sessionId: opened1.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const initialSelected = runtime1.selectSession({
    workspaceId: opened1.workspace.id,
    sessionId: opened1.currentSession.id
  });
  const initialSubagentResult = findTranscriptToolMessage(initialSelected.messages, "tool_result", "Subagent");
  const taskId = String((initialSubagentResult?.contentJson as { llmContent?: { task_id?: string } | null } | undefined)?.llmContent?.task_id ?? "");
  assert.ok(taskId);
  const taskPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    opened1.currentSession.id,
    "other",
    "tasks",
    `${taskId}.json`
  );
  await waitFor(() => {
    if (!fs.existsSync(taskPath)) {
      return false;
    }
    const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
    return task.status === "running";
  });

  blockInitialWorker = false;
  const runtime2Gateway = new ScriptedGateway((input) => {
    const isWorkerSidechain = input.prompt.systemPrompt.includes("你是一个被委派的实现型 worker");
    if (isWorkerSidechain) {
      return {
        plan: null,
        turnLabel: "recovered-worker-final",
        finishReason: "stop",
        assistantText: "Recovered worker completed after workspace reopen.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "Recovered worker completed after workspace reopen.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "runtime2-final",
      finishReason: "stop",
      assistantText: "Workspace reopened.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Workspace reopened.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });
  const runtime2 = createPaopaoRuntime({ dataRoot, modelGateway: runtime2Gateway });
  runtime2.openWorkspace(workspaceRoot);

  await waitFor(() => {
    const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
    return task.status === "completed";
  }, 10_000);

  const recoveredTask = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  assert.equal(recoveredTask.status, "completed");
  assert.match(recoveredTask.latestSummary, /Recovered worker completed after workspace reopen/);
  const metadataPath = path.join(
    projectDirFromRoot(dataRoot, workspaceRoot),
    opened1.currentSession.id,
    "subagents",
    `agent-${recoveredTask.childSessionId}.meta.json`
  );
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  assert.equal(metadata.status, "completed");
  assert.equal(metadata.summary, "Recovered worker completed after workspace reopen.");
  const reopenedSelected = runtime2.selectSession({
    workspaceId: opened1.workspace.id,
    sessionId: opened1.currentSession.id
  });
  const completionNotifications = reopenedSelected.messages.filter(
    (message) =>
      message.role === "system" &&
      message.kind === "attachment" &&
      message.contentJson?.source === "subagent_completion"
  );
  assert.equal(completionNotifications.length, 1);
  assert.match(completionNotifications[0]?.contentText ?? "", /Recovered worker completed after workspace reopen\./);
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
  const toolResult = selected.messages.find((message) => message.kind === "tool_result");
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

test("runtime keeps long tool outputs in order across many turns", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const observedToolContents: string[] = [];

  const gateway = new ScriptedGateway((input) => {
    const toolMessages = input.prompt.queryMessages.filter((message) => message.role === "tool");

    if (toolMessages.length >= 9) {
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

  assert.equal(observedToolContents.length, 9);
  assert.match(observedToolContents[0] ?? "", /step-1:/);
  assert.match(observedToolContents[1] ?? "", /^step-2:/);
  assert.match(observedToolContents.at(-1) ?? "", /^step-9:/);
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
      contentText: "compact transcript",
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
        message.content.includes("compact transcript")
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

test("runtime does not auto-create visible primary tasks for ordinary turns", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  const gateway = new ScriptedGateway((input) => {
    const systemNotes = input.prompt.queryMessages
      .filter((message) => message.role === "system" && typeof message.content === "string")
      .map((message) => message.content as string)
      .join("\n");
    if (isMemoryExtractionTurn(input.prompt.queryMessages)) {
      return {
        plan: null,
        turnLabel: "memory-extractor-noop",
        finishReason: "stop",
        assistantText: "No explicit task needed.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "No explicit task needed.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }
    assert.doesNotMatch(systemNotes, /Task id:/);
    return {
      plan: null,
      turnLabel: "plain-primary-response",
      finishReason: "stop",
      assistantText: "No explicit task needed.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "No explicit task needed.",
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
    content: "Make sure the workspace can pass a verification command."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const snapshot = runtime.openWorkspaceForApp(workspaceRoot);
  assert.equal(snapshot.session?.taskId, null);
  assert.deepEqual(snapshot.tasks, []);
});

test("runtime supports explicit task creation and management without linking tasks to the main loop", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");

  const gateway = new ScriptedGateway((input) => {
    const systemNotes = input.prompt.queryMessages
      .filter((message) => message.role === "system" && typeof message.content === "string")
      .map((message) => message.content as string)
      .join("\n");
    if (isMemoryExtractionTurn(input.prompt.queryMessages)) {
      return {
        plan: null,
        turnLabel: "memory-extractor-noop",
        finishReason: "stop",
        assistantText: "No explicit task needed.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "No explicit task needed.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }
    if (!hasToolCall(input.prompt.queryMessages, "TaskCreate")) {
      assert.doesNotMatch(systemNotes, /Task id:/);
    } else if (!hasToolCall(input.prompt.queryMessages, "TaskUpdate")) {
      assert.match(systemNotes, /Task id:/);
    } else {
      assert.doesNotMatch(systemNotes, /Task id:/);
    }

    if (!hasToolCall(input.prompt.queryMessages, "TaskCreate")) {
      return {
        plan: createToolPlanFromInput(
          "TaskCreate",
          {
            title: "Verification task",
            input: "Run and record a verification command."
          },
          { workspaceRoot }
        ),
        turnLabel: "create-explicit-task",
        finishReason: "tool_calls",
        assistantText: "Create a visible task for tracking.",
        toolCallId: "tool_task_create",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Create a visible task for tracking.",
            selectedToolName: "TaskCreate",
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    const transcriptText = input.prompt.queryMessages
      .map((message) => {
        if (typeof message.content === "string") {
          return message.content;
        }
        return JSON.stringify(message.content);
      })
      .join("\n");
    const taskId = transcriptText.match(/Created task (task_[a-z0-9]+)\./i)?.[1];
    assert.ok(taskId);

    if (!hasToolCall(input.prompt.queryMessages, "Bash")) {
      return {
        plan: createToolPlanFromInput(
          "Bash",
          {
            command: `node -e "console.log('verified')"`
          },
          { workspaceRoot }
        ),
        turnLabel: "verify-explicit-task-with-bash",
        finishReason: "tool_calls",
        assistantText: "Run a direct verification command.",
        toolCallId: "tool_task_verify_with_bash",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Run a direct verification command.",
            selectedToolName: "Bash",
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    if (!hasToolCall(input.prompt.queryMessages, "TaskUpdate")) {
      return {
        plan: createToolPlanFromInput(
          "TaskUpdate",
          {
            task_id: taskId,
            status: "completed",
            latest_summary: "Verified and finished.",
            resolution: {
              outcome: "Verified and finished.",
              verification: [
                {
                  kind: "command",
                  label: "node verification",
                  status: "passed",
                  summary: "Command printed verified.",
                  command: `node -e "console.log('verified')"`
                }
              ],
              risks: ["Manual regression checks were not run."],
              requires_user_action: false
            }
          },
          { workspaceRoot }
        ),
        turnLabel: "complete-explicit-task",
        finishReason: "tool_calls",
        assistantText: "Mark the explicit task completed.",
        toolCallId: "tool_task_update",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Mark the explicit task completed.",
            selectedToolName: "TaskUpdate",
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    if (!hasToolCall(input.prompt.queryMessages, "TaskList")) {
      return {
        plan: createToolPlanFromInput(
          "TaskList",
          {
            kind: "user_request"
          },
          { workspaceRoot }
        ),
        turnLabel: "list-explicit-tasks",
        finishReason: "tool_calls",
        assistantText: "List visible tasks.",
        toolCallId: "tool_task_list",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "List visible tasks.",
            selectedToolName: "TaskList",
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "explicit-task-finished",
      finishReason: "stop",
      assistantText: "Tracked the work with explicit tasks only.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Tracked the work with explicit tasks only.",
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
    content: "Track this as an explicit task instead of auto-linking a primary task."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  const snapshot = runtime.openWorkspaceForApp(workspaceRoot);
  assert.equal(snapshot.session?.taskId, null);
  assert.equal(snapshot.tasks.length, 1);
  const task = snapshot.tasks[0];
  assert.ok(task);
  assert.equal(task?.status, "completed");
  assert.equal(task?.latestSummary, "Verified and finished.");
  assert.equal(task?.resolution?.outcome, "Verified and finished.");
  assert.equal(task?.resolution?.verification.length, 1);
  assert.equal(task?.resolution?.verification[0]?.status, "passed");
  assert.deepEqual(task?.resolution?.risks, ["Manual regression checks were not run."]);
  assert.equal(task?.plan.length, 0);

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  const taskListResult = findTranscriptToolMessage(selected.messages, "tool_result", "TaskList");
  const listedTasks = (taskListResult?.contentJson as { llmContent?: { tasks?: Array<{ id: string }> } | null } | undefined)?.llmContent?.tasks ?? [];
  assert.equal(listedTasks.length, 1);
  assert.equal(listedTasks[0]?.id, task?.id);
  assert.match(taskListResult?.contentText ?? "", /status: completed/);
  assert.match(taskListResult?.contentText ?? "", /outcome: Verified and finished\./);
});

test("query loop injects a task closure repair note before replying with a stale explicit task", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");
  let sawTaskClosureRepairNote = false;

  const gateway = new ScriptedGateway((input) => {
    const transcriptText = input.prompt.queryMessages
      .map((message) => {
        if (typeof message.content === "string") {
          return message.content;
        }
        return JSON.stringify(message.content);
      })
      .join("\n");
    const taskId = transcriptText.match(/Created task (task_[a-z0-9]+)\./i)?.[1] ?? null;

    if (hasSystemNote(input.prompt.queryMessages, "# Task Closure Repair")) {
      sawTaskClosureRepairNote = true;
    }

    if (!hasToolCall(input.prompt.queryMessages, "TaskCreate")) {
      return {
        plan: createToolPlanFromInput(
          "TaskCreate",
          {
            title: "Close the explicit task",
            input: "Track the implementation and verification before responding."
          },
          { workspaceRoot }
        ),
        turnLabel: "create-explicit-task-for-closure-guard",
        finishReason: "tool_calls",
        assistantText: "Create an explicit task for this work.",
        toolCallId: "tool_create_explicit_task_for_closure_guard",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Create an explicit task for this work.",
            selectedToolName: "TaskCreate",
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    if (!hasToolCall(input.prompt.queryMessages, "Bash")) {
      return {
        plan: createToolPlanFromInput(
          "Bash",
          {
            command: `node -e "console.log('closure-guard')"`
          },
          { workspaceRoot }
        ),
        turnLabel: "run-substantive-work-before-closure-guard",
        finishReason: "tool_calls",
        assistantText: "Run a verification command before replying.",
        toolCallId: "tool_bash_before_closure_guard",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_calls",
            assistantText: "Run a verification command before replying.",
            selectedToolName: "Bash",
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    if (!hasToolCall(input.prompt.queryMessages, "TaskUpdate")) {
      if (hasSystemNote(input.prompt.queryMessages, "# Task Closure Repair")) {
        assert.ok(taskId);
        return {
          plan: createToolPlanFromInput(
            "TaskUpdate",
            {
              task_id: taskId,
              status: "completed",
              latest_summary: "Task updated after the closure repair note.",
              resolution: {
                outcome: "The explicit task was closed after the repair note forced a state update.",
                verification: [
                  {
                    kind: "command",
                    label: "closure guard command",
                    status: "passed",
                    summary: "Command printed closure-guard.",
                    command: `node -e "console.log('closure-guard')"`
                  }
                ],
                requires_user_action: false
              }
            },
            { workspaceRoot }
          ),
          turnLabel: "repair-explicit-task-before-reply",
          finishReason: "tool_calls",
          assistantText: "Update the explicit task before replying.",
          toolCallId: "tool_task_update_after_closure_guard",
          trace: {
            request: {} as any,
            response: {
              finishReason: "tool_calls",
              assistantText: "Update the explicit task before replying.",
              selectedToolName: "TaskUpdate",
              selectedArgumentsJson: null,
              streamed: false
            }
          }
        };
      }

      return {
        plan: null,
        turnLabel: "premature-final-response-with-open-task",
        finishReason: "stop",
        assistantText: "The command finished and I can report back now.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "The command finished and I can report back now.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "closure-guard-finished",
      finishReason: "stop",
      assistantText: "The explicit task was closed before the final reply.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "The explicit task was closed before the final reply.",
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
    content: "Do the work, but make sure the explicit task is updated before you reply."
  });

  await waitFor(async () => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  assert.equal(sawTaskClosureRepairNote, true);

  const snapshot = runtime.openWorkspaceForApp(workspaceRoot);
  const task = snapshot.tasks[0];
  assert.ok(task);
  assert.equal(task?.status, "completed");
  assert.equal(task?.latestSummary, "Task updated after the closure repair note.");
  assert.equal(
    task?.resolution?.outcome,
    "The explicit task was closed after the repair note forced a state update."
  );

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id
  });
  assert.equal(
    selected.messages.some((message) => (message.contentText ?? "").includes("# Task Closure Repair")),
    false
  );
});

test("runtime executes due automations and records automation runs", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const workspaceRoot = createTempDir("paopao-workspace-");

  const gateway = new ScriptedGateway(() => ({
    plan: null,
    turnLabel: "automation-final",
    finishReason: "stop",
    assistantText: "Automation completed.",
    toolCallId: null,
    trace: {
      request: {} as any,
      response: {
        finishReason: "stop",
        assistantText: "Automation completed.",
        selectedToolName: null,
        selectedArgumentsJson: null,
        streamed: false
      }
    }
  }));

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  const automation = runtime.createAutomation({
    workspaceId: opened.workspace.id,
    name: "Heartbeat check",
    prompt: "Summarize the current workspace status.",
    schedule: {
      preset: "hourly",
      kind: "heartbeat",
      intervalMinutes: 60
    }
  });

  const runs = await runtime.runDueAutomations("2099-01-01T00:00:00.000Z");
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "completed");
  assert.equal(runs[0]?.automationId, automation.id);

  const persistedRuns = runtime.listAutomationRuns({ automationId: automation.id });
  assert.equal(persistedRuns.length, 1);
  assert.equal(persistedRuns[0]?.status, "completed");

  const selected = runtime.selectSession({
    workspaceId: opened.workspace.id,
    sessionId: persistedRuns[0]!.sessionId!
  });
  assert.ok(selected.messages.some((message) => message.role === "user" && message.contentText.includes("Summarize the current workspace status.")));
});

test("runtime exposes runtime capability manifests", async () => {
  const dataRoot = createTempDir("paopao-data-");
  const webFetchService = {
    async fetch() {
      throw new Error("not used");
    },
    getManifest() {
      return {
        name: "web.fetch",
        description: "Fetch a public page.",
        provider: "test-provider",
        input_schema: {
          type: "object"
        },
        tags: ["web"],
        session: {
          mode: "stateless" as const,
          session_type: null
        }
      };
    }
  };

  const runtime = createPaopaoRuntime({
    dataRoot,
    webFetchService
  });
  const manifests = await runtime.listCapabilityManifests();
  assert.equal(manifests.length, 1);
  assert.equal(manifests[0]?.name, "web.fetch");
  assert.equal(manifests[0]?.provider, "test-provider");
});

test("runtime supports multi-model selection, last-used inheritance, fallback to default, and session isolation", async () => {
  const dataRoot = createTempDir("paopao-multimodel-data-");
  const workspaceRoot = createTempDir("paopao-multimodel-ws-");
  const runtime = createPaopaoRuntime({ dataRoot });

  runtime.updateAppSettings({
    models: [
      {
        id: "mdl_default",
        name: "Default Model",
        apiProtocol: "openai_compatible",
        baseUrl: "https://default.example.com/v1",
        apiKey: "key-default",
        model: "gpt-4.1",
        contextWindowTokens: 128_000,
        maxOutputTokens: 8_192,
        thinking: {
          enabled: false,
          protocol: "auto",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium"
        }
      },
      {
        id: "mdl_reasoner",
        name: "Reasoner Pro",
        apiProtocol: "anthropic",
        baseUrl: "https://reasoner.example.com",
        apiKey: "key-reasoner",
        model: "claude-sonnet-4-5",
        contextWindowTokens: 200_000,
        maxOutputTokens: 16_384,
        thinking: {
          enabled: true,
          protocol: "anthropic_budget",
          supportedEfforts: ["off", "low", "medium", "high"],
          defaultEffort: "medium"
        }
      }
    ],
    defaultModelId: "mdl_default"
  });

  const opened = runtime.openWorkspaceForApp(workspaceRoot);
  assert.ok(opened.workspace);
  const firstSession = opened.session!;
  assert.equal(firstSession.modelId, "mdl_default");
  assert.equal(firstSession.thinkingEffort, null);

  // Switch first session to mdl_reasoner with high effort
  const updatedState = runtime.updateSessionModelForApp({
    workspaceId: opened.workspace.id,
    sessionId: firstSession.id,
    modelId: "mdl_reasoner",
    thinkingEffort: "high"
  });
  assert.equal(updatedState.session?.modelId, "mdl_reasoner");
  assert.equal(updatedState.session?.thinkingEffort, "high");
  assert.equal(runtime.getAppSettings().lastUsedModelId, "mdl_reasoner");
  assert.equal(runtime.getAppSettings().lastUsedThinkingEffort, "high");

  // New session automatically picks lastUsedModelId + lastUsedThinkingEffort
  const secondState = runtime.createSessionForApp({ workspaceId: opened.workspace.id });
  assert.equal(secondState.session?.modelId, "mdl_reasoner");
  assert.equal(secondState.session?.thinkingEffort, "high");

  // Switch second session to default model, then view first session again ->
  // viewing/creating doesn't get confused and switching back keeps per-session binding
  runtime.updateSessionModelForApp({
    workspaceId: opened.workspace.id,
    sessionId: secondState.session!.id,
    modelId: "mdl_default",
    thinkingEffort: null
  });
  assert.equal(runtime.getAppSettings().lastUsedModelId, "mdl_default");

  // Selecting firstSession (which is bound to mdl_reasoner) must NOT overwrite global lastUsedModelId
  const reselectedFirst = runtime.selectSessionForApp({
    workspaceId: opened.workspace.id,
    sessionId: firstSession.id
  });
  assert.equal(reselectedFirst.session?.modelId, "mdl_reasoner");
  assert.equal(reselectedFirst.session?.thinkingEffort, "high");
  assert.equal(runtime.getAppSettings().lastUsedModelId, "mdl_default");

  // Delete mdl_reasoner -> new session falls back to defaultModelId when lastUsed was mdl_reasoner
  runtime.updateAppSettings({
    models: [runtime.getAppSettings().models[0]!],
    defaultModelId: "mdl_default",
    lastUsedModelId: "mdl_reasoner"
  });
  const thirdState = runtime.createSessionForApp({ workspaceId: opened.workspace.id });
  assert.equal(thirdState.session?.modelId, "mdl_default");
  assert.equal(thirdState.session?.thinkingEffort, null);
});
