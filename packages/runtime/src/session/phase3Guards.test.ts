import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPaopaoRuntime } from "../index.ts";
import { ModelGateway } from "../model/gateway.ts";
import { classifyModelError, createModelRequestError } from "../model/errors.ts";
import type {
  QueryTurnDecision,
  QueryTurnProviderEvent,
  QueryTurnProviderRequest
} from "../model/types.ts";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition.");
    }
    await wait(20);
  }
}

class Phase3ScriptedGateway extends ModelGateway {
  constructor(
    private readonly handler: (
      input: QueryTurnProviderRequest
    ) => Promise<QueryTurnDecision> | QueryTurnDecision
  ) {
    super();
  }

  override hasQueryTurnFor(): boolean {
    return true;
  }

  override async generateText(): Promise<string | null> {
    return null;
  }

  override async *streamQueryTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    const decision = await this.handler(input);
    yield { type: "decision", decision };
  }
}

test("classifyModelError distinguishes auth errors, context overflow, and transient 5xx/429", () => {
  const authErr = createModelRequestError({
    statusCode: 401,
    errorCode: "invalid_api_key",
    message: "Incorrect API key provided"
  });
  assert.deepEqual(classifyModelError(authErr), {
    isContextOverflow: false,
    isRetryable: false,
    statusCode: 401,
    errorCode: "invalid_api_key"
  });

  const overflowErr = createModelRequestError({
    statusCode: 400,
    errorCode: "context_length_exceeded",
    message: "This model's maximum context length is 128000 tokens."
  });
  assert.deepEqual(classifyModelError(overflowErr), {
    isContextOverflow: true,
    isRetryable: false,
    statusCode: 400,
    errorCode: "context_length_exceeded"
  });

  const rateLimitErr = createModelRequestError({
    statusCode: 429,
    message: "Rate limit exceeded"
  });
  assert.equal(classifyModelError(rateLimitErr).isRetryable, true);
});

test("QueryLoop fails fast on non-retryable 401 error without waiting for 5 retries", async () => {
  const dataRoot = createTempDir("paopao-p3-401-data-");
  const workspaceRoot = createTempDir("paopao-p3-401-ws-");
  let callCount = 0;

  const gateway = new Phase3ScriptedGateway(() => {
    callCount += 1;
    throw createModelRequestError({
      statusCode: 401,
      errorCode: "invalid_api_key",
      message: "Invalid API key"
    });
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "hello"
  });

  await waitFor(() => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "error";
  });

  assert.equal(callCount, 1, "401 error must fail fast on the first attempt without backoff retries");
});

test("QueryLoop halts doom-loop after 5 consecutive identical failing tool calls", async () => {
  const dataRoot = createTempDir("paopao-p3-doom-data-");
  const workspaceRoot = createTempDir("paopao-p3-doom-ws-");
  const missingFile = path.join(workspaceRoot, "does-not-exist.ts");
  let primaryTurnCount = 0;
  let sawGuardNote = false;

  const gateway = new Phase3ScriptedGateway((input) => {
    const isSidechain = input.prompt.systemPrompt.includes("Session 类型：sidechain");
    if (isSidechain) {
      return {
        plan: null,
        turnLabel: "sidechain-noop",
        finishReason: "stop",
        assistantText: "no-op",
        toolCallId: null,
        trace: { request: {} as any, response: {} as any }
      };
    }

    primaryTurnCount += 1;
    if (
      input.prompt.queryMessages.some(
        (m) => m.role === "system" && m.content.includes("# Repeated Tool Failure Guard")
      )
    ) {
      sawGuardNote = true;
    }
    return {
      plan: {
        toolName: "Edit",
        input: { file_path: missingFile, old_string: "a", new_string: "b" },
        inputJson: JSON.stringify({ file_path: missingFile, old_string: "a", new_string: "b" }),
        inputSummary: missingFile,
        stepTitle: "Edit missing file"
      },
      turnLabel: `doom-${primaryTurnCount}`,
      finishReason: "tool_calls",
      assistantText: null,
      toolCallId: `doom_call_${primaryTurnCount}`,
      trace: { request: {} as any, response: {} as any }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Edit missing file"
  });

  await waitFor(() => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "error";
  });

  assert.equal(primaryTurnCount, 5, "Doom-loop guard should halt after 5 consecutive identical failures");
  assert.equal(sawGuardNote, true, "Doom-loop guard should inject a warning note starting at attempt 3");
});

test("QueryLoop performs reactive compaction and retries when model throws context_length_exceeded", async () => {
  const dataRoot = createTempDir("paopao-p3-reactive-data-");
  const workspaceRoot = createTempDir("paopao-p3-reactive-ws-");
  const sampleFile = path.join(workspaceRoot, "sample.txt");
  fs.writeFileSync(sampleFile, "hello reactive compaction", "utf8");

  let primaryCalls = 0;
  let threwOverflowOnce = false;
  let sawCompactedAfterOverflow = false;

  const gateway = new Phase3ScriptedGateway((input) => {
    if (input.prompt.systemPrompt.includes("Session 类型：sidechain")) {
      return {
        plan: null,
        turnLabel: "sidechain-noop",
        finishReason: "stop",
        assistantText: "no-op",
        toolCallId: null,
        trace: { request: {} as any, response: {} as any }
      };
    }

    primaryCalls += 1;
    // 先积累 3 步工具调用（产生足够可压缩的历史消息）
    if (primaryCalls <= 3) {
      return {
        plan: {
          toolName: "Read",
          input: { file_path: sampleFile },
          inputJson: JSON.stringify({ file_path: sampleFile }),
          inputSummary: sampleFile,
          stepTitle: "Read sample"
        },
        turnLabel: `read-${primaryCalls}`,
        finishReason: "tool_calls",
        assistantText: null,
        toolCallId: `reactive_read_${primaryCalls}`,
        trace: { request: {} as any, response: {} as any }
      };
    }

    // 第 4 次模拟服务端返回 400 context_length_exceeded
    if (!threwOverflowOnce) {
      threwOverflowOnce = true;
      throw createModelRequestError({
        statusCode: 400,
        errorCode: "context_length_exceeded",
        message: "This model's maximum context length is 128000 tokens."
      });
    }

    if (input.prompt.compacted) {
      sawCompactedAfterOverflow = true;
    }

    return {
      plan: null,
      turnLabel: "recovered-done",
      finishReason: "stop",
      assistantText: "Recovered after reactive compaction.",
      toolCallId: null,
      trace: { request: {} as any, response: {} as any }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const opened = runtime.openWorkspace(workspaceRoot);
  await runtime.sendMessage({
    workspaceId: opened.workspace.id,
    sessionId: opened.currentSession.id,
    content: "Please inspect sample and recover"
  });

  await waitFor(() => {
    const selected = runtime.selectSession({
      workspaceId: opened.workspace.id,
      sessionId: opened.currentSession.id
    });
    return selected.session.status === "idle";
  });

  assert.equal(threwOverflowOnce, true);
  assert.equal(sawCompactedAfterOverflow, true, "QueryLoop must compact transcript reactively before retrying");
});
