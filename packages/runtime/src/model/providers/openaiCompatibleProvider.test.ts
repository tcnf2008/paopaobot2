import test from "node:test";
import assert from "node:assert/strict";
import type { Logger } from "pino";
import {
  applyOpenAICompatibleThinkingPayload,
  OpenAICompatibleAgentTurnProvider,
  toOpenAIMessages
} from "./openaiCompatibleProvider.ts";
import type { QueryTurnProviderRequest } from "../types.ts";
import type { ModelToolDefinition } from "../../tooling/types.ts";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createLoggerSpy() {
  const infoLogs: Array<{ payload: Record<string, unknown>; message: string }> = [];
  const debugLogs: Array<{ payload: Record<string, unknown>; message: string }> = [];
  const warnLogs: Array<{ payload: Record<string, unknown>; message: string }> = [];

  const logger = {
    info(payload: Record<string, unknown>, message: string) {
      infoLogs.push({ payload, message });
    },
    debug(payload: Record<string, unknown>, message: string) {
      debugLogs.push({ payload, message });
    },
    warn(payload: Record<string, unknown>, message: string) {
      warnLogs.push({ payload, message });
    }
  } as unknown as Logger;

  return {
    logger,
    infoLogs,
    debugLogs,
    warnLogs
  };
}

function getMergedResponse(
  payload: Record<string, unknown> | undefined
): Record<string, unknown> | null {
  const mergedResponse = payload?.mergedResponse;
  return mergedResponse && typeof mergedResponse === "object"
    ? mergedResponse as Record<string, unknown>
    : null;
}

function createStreamingResponse(
  chunks: Array<{ text: string; delayMs?: number }>,
  signal?: AbortSignal | null
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const abortHandler = () => {
        controller.error(signal?.reason ?? new Error("aborted"));
      };
      signal?.addEventListener("abort", abortHandler, { once: true });

      void (async () => {
        try {
          for (const chunk of chunks) {
            if (chunk.delayMs) {
              await wait(chunk.delayMs);
            }
            if (signal?.aborted) {
              return;
            }
            controller.enqueue(encoder.encode(chunk.text));
          }
          controller.close();
        } finally {
          signal?.removeEventListener("abort", abortHandler);
        }
      })();
    }
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream"
    }
  });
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
    accessPermission: "workspace_only",
    sessionId: "session_test_123",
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

test("provider logs compact summary at info level and full payload only when PAOPAO_LOG_LLM_PAYLOAD=1", async () => {
  const originalFetch = globalThis.fetch;
  const originalFlag = process.env.PAOPAO_LOG_LLM_PAYLOAD;
  const { logger, infoLogs, debugLogs, warnLogs } = createLoggerSpy();
  const requestBodies: string[] = [];

  globalThis.fetch = async (_input, init) => {
    requestBodies.push(String(init?.body ?? ""));
    return createStreamingResponse(
      [
        'data: {"choices":[{"delta":{"content":"分析完成。"}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        "data: [DONE]\n\n"
      ].map((text) => ({ text })),
      init?.signal
    );
  };

  try {
    delete process.env.PAOPAO_LOG_LLM_PAYLOAD;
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
    assert.equal(debugLogs.length, 0);
    assert.equal(infoLogs[0]?.message, "LLM request");
    assert.equal(infoLogs[1]?.message, "LLM response");
    assert.equal(infoLogs[0]?.payload.sessionId, "session_test_123");
    assert.equal(infoLogs[1]?.payload.sessionId, "session_test_123");
    assert.equal(infoLogs[0]?.payload.purpose, null);
    assert.equal(infoLogs[1]?.payload.purpose, null);
    assert.equal(infoLogs[0]?.payload.requestUrl, "https://example.test/v2/chat/completions");
    assert.equal(infoLogs[1]?.payload.requestUrl, "https://example.test/v2/chat/completions");
    assert.equal(typeof infoLogs[0]?.payload.requestBodyBytes, "number");
    assert.equal(infoLogs[0]?.payload.requestBodyJson, undefined);
    assert.equal(infoLogs[1]?.payload.responseBodyText, undefined);
    assert.equal(infoLogs[1]?.payload.finishReason, "stop");
    assert.equal(warnLogs.length, 0);
    assert.equal(decision.trace.request.transportRequestBodyJson, undefined);
    assert.equal(decision.trace.response.transportResponseBodyText, undefined);

    process.env.PAOPAO_LOG_LLM_PAYLOAD = "1";
    await provider.runTurn(createRequest());
    assert.equal(debugLogs.length, 3);
    assert.equal(debugLogs[0]?.message, "LLM request payload");
    assert.equal(debugLogs[1]?.message, "LLM response payload");
    assert.equal(debugLogs[2]?.message, "LLM response merged");
    assert.match(String(debugLogs[0]?.payload.requestBodyJson ?? ""), /"stream":true/);
    assert.match(String(debugLogs[1]?.payload.responseBodyText ?? ""), /分析完成/);
    assert.equal(getMergedResponse(debugLogs[2]?.payload)?.assistantText, "分析完成。");
  } finally {
    if (originalFlag === undefined) {
      delete process.env.PAOPAO_LOG_LLM_PAYLOAD;
    } else {
      process.env.PAOPAO_LOG_LLM_PAYLOAD = originalFlag;
    }
    globalThis.fetch = originalFetch;
  }
});

test("provider accepts a base URL that already ends with chat completions", async () => {
  const originalFetch = globalThis.fetch;
  const requestUrls: string[] = [];

  globalThis.fetch = async (input, init) => {
    requestUrls.push(String(input));
    return createStreamingResponse(
      [
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        "data: [DONE]\n\n"
      ].map((text) => ({ text })),
      init?.signal
    );
  };

  try {
    const provider = new OpenAICompatibleAgentTurnProvider({
      baseUrl: "https://example.test/v1/chat/completions",
      apiKey: "secret",
      model: "astron-code-latest",
      timeoutMs: 5_000
    });

    const decision = await provider.runTurn(createRequest());

    assert.equal(requestUrls.length, 1);
    assert.equal(requestUrls[0], "https://example.test/v1/chat/completions");
    assert.equal(decision.assistantText, "ok");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider logs sessionId and purpose for streamed generateText requests", async () => {
  const originalFetch = globalThis.fetch;
  const { logger, infoLogs } = createLoggerSpy();

  globalThis.fetch = async (_input, init) =>
    createStreamingResponse(
      [
        'data: {"choices":[{"delta":{"content":"session memory "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"summary"}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        "data: [DONE]\n\n"
      ].map((text) => ({ text })),
      init?.signal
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

    const response = await provider.generateText({
      workspaceRoot: "/tmp/workspace",
      sessionId: "session_memory_test",
      purpose: "session_memory",
      messages: [
        {
          role: "system",
          content: "system"
        },
        {
          role: "user",
          content: "summarize session"
        }
      ]
    });

    assert.equal(response, "session memory summary");
    assert.equal(infoLogs.length, 2);
    assert.equal(infoLogs[0]?.message, "LLM request");
    assert.equal(infoLogs[1]?.message, "LLM response");
    assert.equal(infoLogs[0]?.payload.sessionId, "session_memory_test");
    assert.equal(infoLogs[1]?.payload.sessionId, "session_memory_test");
    assert.equal(infoLogs[0]?.payload.purpose, "session_memory");
    assert.equal(infoLogs[1]?.payload.purpose, "session_memory");
    assert.equal(infoLogs[0]?.payload.stream, true);
    assert.equal(infoLogs[1]?.payload.stream, true);
    assert.equal(infoLogs[1]?.payload.finishReason, "stop");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider persists raw request and response in trace for malformed tool-like responses", async () => {
  const originalFetch = globalThis.fetch;
  const { logger, infoLogs, warnLogs } = createLoggerSpy();
  const requestBodies: string[] = [];

  globalThis.fetch = async (_input, init) => {
    requestBodies.push(String(init?.body ?? ""));
    return createStreamingResponse(
      [
        'data: {"choices":[{"delta":{"content":"Calling Glob: files matching \\"**/*task*\\"</arg_value>"}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        "data: [DONE]\n\n"
      ].map((text) => ({ text })),
      init?.signal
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

    assert.equal(requestBodies.length, 2);
    assert.match(requestBodies[1] ?? "", /你在上一轮尝试中用纯文本模拟了工具调用/);
    const retryPayload = JSON.parse(requestBodies[1] ?? "{}") as { messages?: Array<{ role: string; content: string }> };
    assert.equal(retryPayload.messages?.[0]?.role, "system");
    assert.doesNotMatch(retryPayload.messages?.[0]?.content ?? "", /你在上一轮尝试中用纯文本模拟了工具调用/);
    assert.equal(retryPayload.messages?.at(-1)?.role, "user");
    assert.match(retryPayload.messages?.at(-1)?.content ?? "", /你在上一轮尝试中用纯文本模拟了工具调用/);
    assert.equal(infoLogs.length, 4);
    assert.equal(infoLogs[3]?.message, "LLM response");
    assert.equal(warnLogs.length, 3);
    assert.match(decision.trace.request.transportRequestBodyJson ?? "", /"tools":\[/);
    assert.equal(decision.trace.response.transportResponseStatus, 200);
    assert.match(
      decision.trace.response.transportResponseBodyText ?? "",
      /Calling Glob: files matching/
    );
    assert.equal(decision.trace.response.assistantText, null);
    assert.equal(decision.assistantText, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider retries once when a stream simulates a tool call in plain text", async () => {
  const originalFetch = globalThis.fetch;
  const requestBodies: string[] = [];
  let requestCount = 0;

  globalThis.fetch = async (_input, init) => {
    requestBodies.push(String(init?.body ?? ""));
    requestCount += 1;
    if (requestCount === 1) {
      return createStreamingResponse(
        [
          'data: {"choices":[{"delta":{"content":"Calling Glob<arg_key>pattern</arg_key><arg_value>**/*task*</arg_value>"}}]}\n\n',
          'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
          "data: [DONE]\n\n"
        ].map((text) => ({ text })),
        init?.signal
      );
    }

    return createStreamingResponse(
      [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"Glob","arguments":"{\\"pattern\\":\\"**/*task*\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
        "data: [DONE]\n\n"
      ].map((text) => ({ text })),
      init?.signal
    );
  };

  try {
    const provider = new OpenAICompatibleAgentTurnProvider({
      baseUrl: "https://example.test/v2",
      apiKey: "secret",
      model: "astron-code-latest",
      timeoutMs: 5_000
    });

    const decision = await provider.runTurn(createRequest());

    assert.equal(requestBodies.length, 2);
    assert.doesNotMatch(requestBodies[0] ?? "", /你在上一轮尝试中用纯文本模拟了工具调用/);
    assert.match(requestBodies[1] ?? "", /你在上一轮尝试中用纯文本模拟了工具调用/);
    assert.equal(decision.plan?.toolName, "Glob");
    assert.equal(decision.assistantText, null);
    assert.deepEqual(decision.toolCalls, [
      {
        id: "call_1",
        name: "Glob",
        argumentsJson: '{"pattern":"**/*task*"}'
      }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider logs merged streamed tool call response at debug level when payload logging is enabled", async () => {
  const originalFetch = globalThis.fetch;
  const originalFlag = process.env.PAOPAO_LOG_LLM_PAYLOAD;
  const { logger, debugLogs } = createLoggerSpy();

  globalThis.fetch = async (_input, init) =>
    createStreamingResponse(
      [
        'data: {"choices":[{"delta":{"content":"继续阅读","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"Read","arguments":"{\\"file_path\\":\\"/tmp/workspace/demo.txt\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
        "data: [DONE]\n\n"
      ].map((text) => ({ text })),
      init?.signal
    );

  try {
    process.env.PAOPAO_LOG_LLM_PAYLOAD = "1";
    const provider = new OpenAICompatibleAgentTurnProvider(
      {
        baseUrl: "https://example.test/v2",
        apiKey: "secret",
        model: "astron-code-latest",
        timeoutMs: 5_000
      },
      logger
    );

    await provider.runTurn(createRequest());

    assert.equal(debugLogs[2]?.message, "LLM response merged");
    assert.equal(getMergedResponse(debugLogs[2]?.payload)?.assistantText, "继续阅读");
    assert.deepEqual(getMergedResponse(debugLogs[2]?.payload)?.toolCalls, [
      {
        id: "call_1",
        type: "function",
        function: {
          name: "Read",
          arguments: '{"file_path":"/tmp/workspace/demo.txt"}'
        }
      }
    ]);
  } finally {
    if (originalFlag === undefined) {
      delete process.env.PAOPAO_LOG_LLM_PAYLOAD;
    } else {
      process.env.PAOPAO_LOG_LLM_PAYLOAD = originalFlag;
    }
    globalThis.fetch = originalFetch;
  }
});

test("provider throws retryable stream_truncated error when SSE ends without [DONE] or finish_reason", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    createStreamingResponse(
      ['data: {"choices":[{"delta":{"content":"halfway"}}]}\n\n'].map((text) => ({ text })),
      init?.signal
    );

  try {
    const provider = new OpenAICompatibleAgentTurnProvider({
      baseUrl: "https://example.test/v2",
      apiKey: "secret",
      model: "astron-code-latest",
      timeoutMs: 5_000
    });

    await assert.rejects(
      () => provider.runTurn(createRequest()),
      (error: any) =>
        error?.statusCode === 502 &&
        error?.errorCode === "stream_truncated" &&
        error?.isRetryable === true
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider extracts reasoningTokens from completion_tokens_details in streamed usage", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    createStreamingResponse(
      [
        'data: {"choices":[{"delta":{"content":"done"}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"prompt_tokens":120,"completion_tokens":80,"completion_tokens_details":{"reasoning_tokens":50},"prompt_tokens_details":{"cached_tokens":60}}}\n\n',
        "data: [DONE]\n\n"
      ].map((text) => ({ text })),
      init?.signal
    );

  try {
    const provider = new OpenAICompatibleAgentTurnProvider({
      baseUrl: "https://example.test/v2",
      apiKey: "secret",
      model: "o3-mini",
      timeoutMs: 5_000
    });
    const decision = await provider.runTurn(createRequest());
    assert.deepEqual(decision.usage, {
      inputTokens: 120,
      outputTokens: 80,
      reasoningTokens: 50,
      cacheReadInputTokens: 60
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider streaming idle timeout allows long streams when chunks keep arriving", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (_input, init) =>
    createStreamingResponse(
      [
        {
          text: 'data: {"choices":[{"delta":{"content":"第1段"}}]}\n\n',
          delayMs: 10
        },
        {
          text: 'data: {"choices":[{"delta":{"content":"第2段"}}]}\n\n',
          delayMs: 20
        },
        {
          text: 'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
          delayMs: 20
        },
        {
          text: "data: [DONE]\n\n",
          delayMs: 20
        }
      ],
      init?.signal
    );

  try {
    const provider = new OpenAICompatibleAgentTurnProvider({
      baseUrl: "https://example.test/v2",
      apiKey: "secret",
      model: "astron-code-latest",
      timeoutMs: 25
    });

    const decision = await provider.runTurn(createRequest());
    assert.equal(decision.assistantText, "第1段第2段");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider streaming idle timeout aborts when no chunk arrives before timeout", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (_input, init) =>
    createStreamingResponse(
      [
        {
          text: 'data: {"choices":[{"delta":{"content":"开头"}}]}\n\n',
          delayMs: 5
        },
        {
          text: 'data: {"choices":[{"delta":{"content":"过慢"}}]}\n\n',
          delayMs: 40
        }
      ],
      init?.signal
    );

  try {
    const provider = new OpenAICompatibleAgentTurnProvider({
      baseUrl: "https://example.test/v2",
      apiKey: "secret",
      model: "astron-code-latest",
      timeoutMs: 20
    });

    await assert.rejects(
      () => provider.runTurn(createRequest()),
      (error: unknown) =>
        error instanceof Error &&
        error.name === "TimeoutError" &&
        error.message.includes("inactivity")
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("toOpenAIMessages maps QueryProtocolContentPart image blocks into OpenAI image_url format", () => {
  const messages = [
    {
      role: "system" as const,
      content: "system prompt"
    },
    {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "Check this screenshot" },
        {
          type: "image" as const,
          mimeType: "image/png",
          dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
          name: "pixel.png"
        }
      ]
    },
    {
      role: "user" as const,
      content: "plain text user message"
    }
  ];

  const mapped = toOpenAIMessages(messages);
  assert.equal(mapped.length, 3);
  assert.equal(mapped[0].role, "system");
  assert.equal(mapped[0].content, "system prompt");

  assert.equal(mapped[1].role, "user");
  assert.ok(Array.isArray(mapped[1].content));
  const userParts = mapped[1].content as Array<{ type: string; [key: string]: unknown }>;
  assert.equal(userParts.length, 2);
  assert.deepEqual(userParts[0], { type: "text", text: "Check this screenshot" });
  assert.deepEqual(userParts[1], {
    type: "image_url",
    image_url: {
      url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    }
  });

  assert.equal(mapped[2].role, "user");
  assert.equal(mapped[2].content, "plain text user message");
});

test("applyOpenAICompatibleThinkingPayload injects protocol-specific parameters and avoids reasoning temperature errors", () => {
  const basePayload = {
    model: "gpt-5",
    temperature: 0.1,
    max_tokens: 8_192,
    messages: [{ role: "user" as const, content: "hi" }]
  };

  const openaiPayload = applyOpenAICompatibleThinkingPayload(basePayload, {
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-5",
    thinkingConfig: {
      enabled: true,
      protocol: "openai_reasoning_effort",
      supportedEfforts: ["low", "medium", "high"],
      defaultEffort: "medium"
    },
    thinkingEffort: "high"
  });
  assert.equal(openaiPayload.reasoning_effort, "high");
  assert.equal(openaiPayload.temperature, undefined);
  assert.equal(openaiPayload.max_completion_tokens, 16_384);
  assert.equal(openaiPayload.max_tokens, undefined);

  const qwenPayload = applyOpenAICompatibleThinkingPayload(
    { ...basePayload, model: "qwen3.6-plus" },
    {
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen3.6-plus",
      thinkingConfig: {
        enabled: true,
        protocol: "qwen_thinking",
        supportedEfforts: ["off", "low", "high"],
        defaultEffort: "low"
      },
      thinkingEffort: "low"
    }
  );
  assert.equal(qwenPayload.enable_thinking, true);
  assert.equal(qwenPayload.thinking_budget, 4_096);

  const glmOffPayload = applyOpenAICompatibleThinkingPayload(
    { ...basePayload, model: "glm-4.7" },
    {
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      model: "glm-4.7",
      thinkingConfig: {
        enabled: true,
        protocol: "glm_thinking",
        supportedEfforts: ["off", "medium"],
        defaultEffort: "medium"
      },
      thinkingEffort: "off"
    }
  );
  assert.deepEqual(glmOffPayload.thinking, { type: "disabled" });

  // OpenAI reasoning models (gpt-5 / o3 / etc.) omit temperature and use max_completion_tokens
  // on api.openai.com even when thinking is disabled or thinkingEffort is null (e.g. generateText)
  const reasoningNoThinkingPayload = applyOpenAICompatibleThinkingPayload(
    { ...basePayload, model: "o3-mini" },
    {
      baseUrl: "https://api.openai.com/v1",
      model: "o3-mini",
      thinkingConfig: {
        enabled: false,
        protocol: "auto",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium"
      },
      thinkingEffort: null
    }
  );
  assert.equal(reasoningNoThinkingPayload.temperature, undefined);
  assert.equal(reasoningNoThinkingPayload.max_completion_tokens, 8_192);
  assert.equal(reasoningNoThinkingPayload.max_tokens, undefined);

  // Qwen/GLM explicitly disable thinking when thinkingEffort is null (background disableThinking)
  const qwenBgDisabled = applyOpenAICompatibleThinkingPayload(
    { ...basePayload, model: "qwen3.6-plus" },
    {
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen3.6-plus",
      thinkingConfig: {
        enabled: true,
        protocol: "qwen_thinking",
        supportedEfforts: ["low", "high"],
        defaultEffort: "low"
      },
      thinkingEffort: null
    }
  );
  assert.equal(qwenBgDisabled.enable_thinking, false);
});

test("provider preserves multiple parallel tool calls in a single streamed turn without premature truncation", async () => {
  const originalFetch = globalThis.fetch;
  const requestBodies: string[] = [];

  globalThis.fetch = async (_input, init) => {
    requestBodies.push(String(init?.body ?? ""));
    return createStreamingResponse(
      [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"Glob","arguments":"{\\"pattern\\":\\"*.ts\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_2","type":"function","function":{"name":"Glob","arguments":"{\\"pattern\\":\\"*.json\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
        "data: [DONE]\n\n"
      ].map((text) => ({ text })),
      init?.signal
    );
  };

  try {
    const provider = new OpenAICompatibleAgentTurnProvider({
      baseUrl: "https://example.test/v2",
      apiKey: "secret",
      model: "gpt-4o",
      timeoutMs: 5_000
    });

    const decision = await provider.runTurn(createRequest());
    assert.equal(requestBodies.length, 1);
    assert.doesNotMatch(requestBodies[0] ?? "", /"parallel_tool_calls":false/);
    assert.equal(decision.toolCalls?.length, 2);
    assert.equal(decision.plannedToolCalls?.length, 2);
    assert.equal(decision.toolCalls?.[0]?.id, "call_1");
    assert.equal(decision.toolCalls?.[1]?.id, "call_2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("toOpenAIMessages converts trailing dynamic system reminders without emitting post-history system roles", () => {
  const afterUser = toOpenAIMessages([
    { role: "system", content: "Static base system prompt" },
    { role: "system", content: "Static memory manifest" },
    { role: "user", content: "Hello world" },
    { role: "system", content: "<system-reminder>\nTask status: running\n</system-reminder>" }
  ]);
  assert.equal(afterUser.length, 3);
  assert.equal(afterUser[0]?.role, "system");
  assert.equal(afterUser[1]?.role, "system");
  assert.equal(afterUser[2]?.role, "user");
  assert.match(String(afterUser[2]?.content), /Hello world/);
  assert.match(String(afterUser[2]?.content), /<system-reminder>/);

  const afterTool = toOpenAIMessages([
    { role: "system", content: "Static base system prompt" },
    { role: "user", content: "Check files" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "Glob", arguments: "{}" } }]
    },
    { role: "tool", tool_call_id: "c1", content: "a.ts" },
    { role: "system", content: "<system-reminder>\nGuard note\n</system-reminder>" }
  ]);
  assert.equal(afterTool.length, 5);
  assert.equal(afterTool[4]?.role, "user");
  assert.equal(afterTool[4]?.content, "<system-reminder>\nGuard note\n</system-reminder>");
});

test("applyOpenAICompatibleThinkingPayload raises default 8192 max_tokens for thinking models while respecting custom limits", () => {
  const qwenHigh = applyOpenAICompatibleThinkingPayload(
    {
      model: "qwen3.6-plus",
      temperature: 0.1,
      max_tokens: 8_192,
      messages: [{ role: "user", content: "hi" }]
    },
    {
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen3.6-plus",
      thinkingConfig: {
        enabled: true,
        protocol: "qwen_thinking",
        supportedEfforts: ["off", "low", "medium", "high"],
        defaultEffort: "medium"
      },
      thinkingEffort: "high"
    }
  );
  assert.equal(qwenHigh.enable_thinking, true);
  assert.ok((qwenHigh.max_tokens ?? 0) >= 16_384);

  const customLimitPayload = applyOpenAICompatibleThinkingPayload(
    {
      model: "gpt-5",
      temperature: 0.1,
      max_tokens: 6_000,
      messages: [{ role: "user", content: "hi" }]
    },
    {
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5",
      thinkingConfig: {
        enabled: true,
        protocol: "openai_reasoning_effort",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium"
      },
      thinkingEffort: "high"
    }
  );
  assert.equal(customLimitPayload.max_completion_tokens, 6_000);
});

test("provider falls back stepwise on output token range 400 and does not misclassify context length 400", async () => {
  const originalFetch = globalThis.fetch;
  const seenMaxTokens: number[] = [];
  let callIndex = 0;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number };
    if (typeof parsed.max_tokens === "number") {
      seenMaxTokens.push(parsed.max_tokens);
    }
    callIndex += 1;
    if (callIndex === 1) {
      return new Response(
        JSON.stringify({
          error: {
            message: "Invalid max_tokens: must be in range of [1, 16384]",
            type: "invalid_request_error"
          }
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      [
        'data: {"id":"chatcmpl_1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
        'data: {"id":"chatcmpl_1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        "data: [DONE]"
      ].join("\n\n") + "\n\n",
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  }) as typeof fetch;

  try {
    const provider = new OpenAICompatibleAgentTurnProvider({
      baseUrl: "https://example.invalid/stepwise-cap/v1",
      apiKey: "test-key",
      model: "qwen-cap-16k",
      timeoutMs: 5_000,
      maxOutputTokens: 8_192,
      thinkingConfig: {
        enabled: true,
        protocol: "qwen_thinking",
        supportedEfforts: ["off", "low", "medium", "high", "max"],
        defaultEffort: "medium"
      },
      thinkingEffort: "max"
    });

    const text = await provider.generateText({
      workspaceRoot: process.cwd(),
      messages: [{ role: "user", content: "hello" }]
    });
    assert.equal(text, "ok");
    // 首次按 effort=max 抬高到 32768，收到 range [1, 16384] 后精准降级到 16384 而非锁死 8192
    assert.deepEqual(seenMaxTokens, [32_768, 16_384]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 验证 context length 超限 400（即使文案提及 max_tokens）不会被误判为输出上限 400 并触发降级重试
  let contextOverflowCalls = 0;
  globalThis.fetch = (async () => {
    contextOverflowCalls += 1;
    return new Response(
      JSON.stringify({
        error: {
          message:
            "This model's maximum context length is 128000 tokens. However, your messages plus max_tokens exceed the limit.",
          code: "context_length_exceeded"
        }
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const provider = new OpenAICompatibleAgentTurnProvider({
      baseUrl: "https://example.invalid/context-overflow/v1",
      apiKey: "test-key",
      model: "qwen-overflow-check",
      timeoutMs: 5_000,
      maxOutputTokens: 8_192,
      thinkingConfig: {
        enabled: true,
        protocol: "qwen_thinking",
        supportedEfforts: ["off", "low", "medium", "high"],
        defaultEffort: "medium"
      },
      thinkingEffort: "high"
    });

    await assert.rejects(
      () =>
        provider.generateText({
          workspaceRoot: process.cwd(),
          messages: [{ role: "user", content: "hello" }]
        }),
      /maximum context length/i
    );
    assert.equal(contextOverflowCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
