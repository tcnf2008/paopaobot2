import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createPaopaoRuntime } from "./index.ts";
import { ModelGateway } from "./model/gateway.ts";
import { createToolPlanFromInput } from "./tooling/registry.ts";
import type { QueryTurnDecision, QueryTurnProviderRequest } from "./model/types.ts";
import type { QueryProtocolMessage } from "./planning/prompt.ts";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function workspaceIdFromRoot(rootPath: string): string {
  return `ws_${createHash("sha1").update(rootPath).digest("hex").slice(0, 16)}`;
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
    ) => Promise<QueryTurnDecision> | QueryTurnDecision
  ) {
    super({});
  }

  override get hasQueryTurn(): boolean {
    return true;
  }

  override async runQueryTurn(input: QueryTurnProviderRequest): Promise<QueryTurnDecision> {
    return await this.responder(input);
  }
}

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

    if (hasToolCall(input.prompt.queryMessages, "Write") && !hasToolCall(input.prompt.queryMessages, "Edit")) {
      return {
        plan: createToolPlanFromInput(
          "Edit",
          {
            file_path: targetFile,
            patch: "<<<<<<< SEARCH\nhello\n=======\nhello world\n>>>>>>> REPLACE"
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
      "assistant:text"
    ]
  );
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
});

test("runtime compacts old transcript context into a structured summary", async () => {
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
        lastMessageAt: "2025-01-01T00:00:30.000Z",
        messageCount: 30,
        compactedMessageCount: 0,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:30.000Z"
      },
      null,
      2
    )
  );

  const transcriptLines: string[] = [];
  for (let index = 1; index <= 30; index += 1) {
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

  const gateway = new ScriptedGateway(() => ({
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

  const compaction = JSON.parse(
    fs.readFileSync(path.join(workspaceDir, "compactions", `${sessionId}.json`), "utf8")
  );
  assert.equal(compaction.summaryVersion, 2);
  assert.ok(compaction.structuredSummary.facts.length > 0);
  assert.ok(compaction.structuredSummary.completedActions.length >= 0);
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
  const sidechainSession = selected.sessions.find(
    (session) => session.parentSessionId === opened.currentSession.id && session.kind === "sidechain"
  );
  assert.ok(sidechainSession);

  const taskFiles = fs.readdirSync(
    path.join(dataRoot, "workspaces", opened.workspace.id, "tasks")
  );
  assert.ok(taskFiles.length > 0);

  const task = JSON.parse(
    fs.readFileSync(
      path.join(dataRoot, "workspaces", opened.workspace.id, "tasks", taskFiles[0]),
      "utf8"
    )
  );
  assert.equal(task.status, "completed");
  assert.equal(task.childSessionId, sidechainSession?.id);
  assert.match(selected.messages.at(-1)?.contentText ?? "", /integrated the sidechain result/);
});
