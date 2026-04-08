import test from "node:test";
import assert from "node:assert/strict";
import type { Logger } from "pino";
import { OpenAICompatibleAgentTurnProvider } from "./openaiCompatibleProvider.ts";
import type { QueryTurnProviderRequest } from "../types.ts";
import type { ModelToolDefinition } from "../../tooling/types.ts";

function createLoggerSpy() {
  const infoLogs: Array<{ payload: Record<string, unknown>; message: string }> = [];
  const warnLogs: Array<{ payload: Record<string, unknown>; message: string }> = [];

  const logger = {
    info(payload: Record<string, unknown>, message: string) {
      infoLogs.push({ payload, message });
    },
    warn(payload: Record<string, unknown>, message: string) {
      warnLogs.push({ payload, message });
    }
  } as unknown as Logger;

  return {
    logger,
    infoLogs,
    warnLogs
  };
}

function createRequest(): QueryTurnProviderRequest {
  const tool: ModelToolDefinition = {
    name: "Glob",
    description: "List matching files.",
    input_schema: {
      type: "object" as const,
      additionalProperties: false,
      properties: {
        pattern: {
          type: "string" as const
        }
      }
    }
  };

  return {
    workspaceRoot: "/tmp/workspace",
    prompt: {
      systemPrompt: "system",
      iterationNo: 4,
      tools: [tool],
      toolDefinitionsJson: JSON.stringify([tool]),
      availableToolNames: ["Glob"],
      queryMessages: [
        {
          role: "system",
          content: "system"
        },
        {
          role: "user",
          content: "find task files"
        }
      ],
      transcriptDebugText: "1. system\n2. user",
      compacted: false
    }
  };
}

test("provider logs raw request and response for normal streamed responses", async () => {
  const originalFetch = globalThis.fetch;
  const { logger, infoLogs, warnLogs } = createLoggerSpy();
  const requestBodies: string[] = [];

  globalThis.fetch = async (_input, init) => {
    requestBodies.push(String(init?.body ?? ""));
    return new Response(
      [
        'data: {"choices":[{"delta":{"content":"分析完成。"}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        "data: [DONE]\n\n"
      ].join(""),
      {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream"
        }
      }
    );
  };

  try {
    const provider = new OpenAICompatibleAgentTurnProvider(
      {
        baseUrl: "https://example.test/v2",
        apiKey: "secret",
        model: "astron-code-latest",
        timeoutMs: 5_000
      },
      logger
    );

    const decision = await provider.runTurn(createRequest());

    assert.equal(requestBodies.length, 1);
    assert.equal(infoLogs.length, 2);
    assert.equal(infoLogs[0]?.message, "LLM request");
    assert.equal(infoLogs[1]?.message, "LLM response");
    assert.equal(warnLogs.length, 0);
    assert.match(String(infoLogs[0]?.payload.requestBodyJson ?? ""), /"stream":true/);
    assert.match(String(infoLogs[1]?.payload.responseBodyText ?? ""), /分析完成/);
    assert.equal(decision.trace.request.transportRequestBodyJson, undefined);
    assert.equal(decision.trace.response.transportResponseBodyText, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider persists raw request and response in trace for malformed tool-like responses", async () => {
  const originalFetch = globalThis.fetch;
  const { logger, infoLogs, warnLogs } = createLoggerSpy();

  globalThis.fetch = async () =>
    new Response(
      [
        'data: {"choices":[{"delta":{"content":"Calling Glob: files matching \\"**/*task*\\"</arg_value>"}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        "data: [DONE]\n\n"
      ].join(""),
      {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream"
        }
      }
    );

  try {
    const provider = new OpenAICompatibleAgentTurnProvider(
      {
        baseUrl: "https://example.test/v2",
        apiKey: "secret",
        model: "astron-code-latest",
        timeoutMs: 5_000
      },
      logger
    );

    const decision = await provider.runTurn(createRequest());

    assert.equal(infoLogs.length, 2);
    assert.equal(warnLogs.length, 1);
    assert.match(decision.trace.request.transportRequestBodyJson ?? "", /"tools":\[/);
    assert.equal(decision.trace.response.transportResponseStatus, 200);
    assert.match(
      decision.trace.response.transportResponseBodyText ?? "",
      /Calling Glob: files matching/
    );
    assert.equal(decision.trace.response.assistantText, 'Calling Glob: files matching "**/*task*"</arg_value>');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
