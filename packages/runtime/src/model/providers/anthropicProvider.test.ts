import assert from "node:assert/strict";
import test from "node:test";
import {
  AnthropicAgentTurnProvider,
  applyAnthropicThinkingPayload,
  toAnthropicMessages,
  readAnthropicAgentTurnConfig,
  sanitizeAnthropicJsonForLog
} from "./anthropicProvider.ts";
import { ModelRequestError } from "../errors.ts";
import type { QueryProtocolMessage } from "../../planning/prompt.ts";

test("toAnthropicMessages injects cache_control on base system prompt and preserves dynamic notes without cache_control", () => {
  const messages: QueryProtocolMessage[] = [
    {
      role: "system",
      content: "你是 PaoPao 助手，这是静态系统提示词。"
    },
    {
      role: "system",
      content: "动态上下文 Note 1：Task id 123"
    },
    {
      role: "system",
      content: "动态上下文 Note 2：Browser state"
    },
    {
      role: "user",
      content: "请帮我查看项目文件"
    }
  ];

  const result = toAnthropicMessages(messages);
  assert.ok(Array.isArray(result.system), "System prompt should be formatted as array of blocks");
  assert.equal(result.system.length, 2, "Should have 2 system blocks: static and dynamic");

  // 第一块静态系统提示必须带有 cache_control
  assert.equal(result.system[0].text, "你是 PaoPao 助手，这是静态系统提示词。");
  assert.deepEqual(result.system[0].cache_control, { type: "ephemeral" });

  // 第二块动态 context notes 组合在一起，且不带 cache_control
  assert.ok(result.system[1].text.includes("动态上下文 Note 1"));
  assert.ok(result.system[1].text.includes("动态上下文 Note 2"));
  assert.equal(result.system[1].cache_control, undefined);
});

test("toAnthropicMessages injects cache_control breakpoint on second-last user message in multi-turn conversation", () => {
  const messages: QueryProtocolMessage[] = [
    { role: "system", content: "System instructions" },
    { role: "user", content: "第一轮用户输入" },
    {
      role: "assistant",
      content: "第一轮回复",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "Read", arguments: '{"file_path":"test.ts"}' }
        }
      ]
    },
    { role: "tool", tool_call_id: "call_1", content: "file content" },
    { role: "assistant", content: "已读取文件" },
    { role: "user", content: "第二轮用户输入" }
  ];

  const result = toAnthropicMessages(messages);
  const userMessages = result.messages.filter((m) => m.role === "user");
  assert.ok(userMessages.length >= 2, "Should have at least 2 user-role messages");

  // 倒数第二个 user message 的最后一个 block 应该打上 cache_control
  const secondLastUserMsg = userMessages[userMessages.length - 2];
  const lastBlock = secondLastUserMsg.content[secondLastUserMsg.content.length - 1];
  assert.ok(lastBlock && lastBlock.type !== "thinking" && lastBlock.type !== "redacted_thinking");
  assert.deepEqual(lastBlock.cache_control, { type: "ephemeral" });

  // 最后一个（最新）user message 的 block 不应该打 cache_control
  const latestUserMsg = userMessages[userMessages.length - 1];
  const latestBlock = latestUserMsg.content[latestUserMsg.content.length - 1];
  assert.ok(latestBlock && latestBlock.type !== "thinking" && latestBlock.type !== "redacted_thinking");
  assert.equal(latestBlock.cache_control, undefined);
});

test("toAnthropicMessages prepends user prompt if history begins with assistant message", () => {
  const messages: QueryProtocolMessage[] = [
    { role: "assistant", content: "这是历史截断后的 assistant 回复" },
    { role: "user", content: "继续" }
  ];

  const result = toAnthropicMessages(messages);
  assert.equal(result.messages[0].role, "user", "First message must be user for Anthropic protocol compliance");
});

test("readAnthropicAgentTurnConfig parses environment and overrides", () => {
  const config = readAnthropicAgentTurnConfig(
    { baseUrl: "https://api.anthropic.com/v1/messages", apiKey: "test-key", model: "claude-3-5-sonnet" },
    {}
  );
  assert.ok(config);
  assert.equal(config.baseUrl, "https://api.anthropic.com");
  assert.equal(config.apiKey, "test-key");
  assert.equal(config.model, "claude-3-5-sonnet");
  assert.equal(config.enablePromptCaching, true);
});

test("toAnthropicMessages respects enablePromptCaching: false", () => {
  const messages: QueryProtocolMessage[] = [
    { role: "system", content: "System instructions" },
    { role: "user", content: "第一轮用户输入" },
    { role: "assistant", content: "第一轮回复" },
    { role: "user", content: "第二轮用户输入" }
  ];

  const result = toAnthropicMessages(messages, { enablePromptCaching: false });
  assert.ok(result.system);
  assert.equal(result.system[0].cache_control, undefined, "System block should not have cache_control when disabled");

  for (const message of result.messages) {
    for (const block of message.content) {
      if (block.type !== "thinking" && block.type !== "redacted_thinking") {
        assert.equal(block.cache_control, undefined, "Message blocks should not have cache_control when disabled");
      }
    }
  }
});

test("toAnthropicMessages maps QueryProtocolContentPart image blocks into Anthropic image block format", () => {
  const messages: QueryProtocolMessage[] = [
    { role: "system", content: "System instructions" },
    {
      role: "user",
      content: [
        { type: "text", text: "Look at this UI screenshot" },
        {
          type: "image",
          mimeType: "image/png",
          dataBase64: "dGVzdC1iYXNlNjQ=",
          name: "screenshot.png"
        }
      ]
    }
  ];

  const result = toAnthropicMessages(messages);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].role, "user");
  assert.equal(result.messages[0].content.length, 2);

  assert.deepEqual(result.messages[0].content[0], {
    type: "text",
    text: "Look at this UI screenshot"
  });

  assert.deepEqual(result.messages[0].content[1], {
    type: "image",
    source: {
      type: "base64",
      media_type: "image/png",
      data: "dGVzdC1iYXNlNjQ="
    }
  });
});

test("sanitizeAnthropicJsonForLog sanitizes base64 image data in transport JSON regardless of key order", () => {
  const jsonWithNormalOrder = JSON.stringify({
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "super-huge-base64-content"
            }
          }
        ]
      }
    ]
  });

  const sanitizedNormal = sanitizeAnthropicJsonForLog(jsonWithNormalOrder);
  assert.ok(!sanitizedNormal.includes("super-huge-base64-content"));
  assert.ok(sanitizedNormal.includes('[omitted]'));

  const jsonWithReversedOrder = JSON.stringify({
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              data: "super-huge-base64-reversed-content",
              media_type: "image/png",
              type: "base64"
            }
          }
        ]
      }
    ]
  });

  const sanitizedReversed = sanitizeAnthropicJsonForLog(jsonWithReversedOrder);
  assert.ok(!sanitizedReversed.includes("super-huge-base64-reversed-content"));
  assert.ok(sanitizedReversed.includes('[omitted]'));

  // 测试带缩进/空格格式化的 JSON 字符串同样能被脱敏
  const formattedJson = JSON.stringify(
    {
      source: {
        type: "base64",
        media_type: "image/png",
        data: "formatted-base64-payload"
      }
    },
    null,
    2
  );
  const sanitizedFormatted = sanitizeAnthropicJsonForLog(formattedJson);
  assert.ok(!sanitizedFormatted.includes("formatted-base64-payload"));
  assert.ok(sanitizedFormatted.includes('[omitted]'));
});

test("applyAnthropicThinkingPayload raises max_tokens to preserve full thinking budget plus output reserve", () => {
  const raised = applyAnthropicThinkingPayload(
    {
      model: "claude-sonnet-4-5",
      max_tokens: 8_192,
      messages: [{ role: "user", content: [{ type: "text", text: "solve" }] }]
    },
    {
      model: "claude-sonnet-4-5",
      thinkingConfig: {
        enabled: true,
        protocol: "anthropic_budget",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium"
      },
      thinkingEffort: "high"
    }
  );
  assert.deepEqual(raised.thinking, { type: "enabled", budget_tokens: 24_576 });
  assert.equal(raised.max_tokens, 24_576 + 4_096);

  const adaptive = applyAnthropicThinkingPayload(
    {
      model: "claude-opus-4-6",
      max_tokens: 16_384,
      messages: [{ role: "user", content: [{ type: "text", text: "solve" }] }]
    },
    {
      model: "claude-opus-4-6",
      thinkingConfig: {
        enabled: true,
        protocol: "anthropic_adaptive",
        supportedEfforts: ["low", "medium", "high", "max"],
        defaultEffort: "medium"
      },
      thinkingEffort: "max"
    }
  );
  assert.deepEqual(adaptive.thinking, { type: "adaptive" });
  assert.deepEqual(adaptive.output_config, { effort: "max" });

  // 显式配置了模型上限（如 16384）时，不应突破该上限，而是反向裁剪思考预算
  const capped = applyAnthropicThinkingPayload(
    {
      model: "claude-sonnet-4-5",
      max_tokens: 16_384,
      messages: [{ role: "user", content: [{ type: "text", text: "solve" }] }]
    },
    {
      model: "claude-sonnet-4-5",
      thinkingConfig: {
        enabled: true,
        protocol: "anthropic_budget",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium"
      },
      thinkingEffort: "high"
    }
  );
  assert.equal(capped.max_tokens, 16_384);
  assert.deepEqual(capped.thinking, { type: "enabled", budget_tokens: 16_384 - 4_096 });

  // 若当前工具循环中已有不含 thinking block 的 assistant 消息，必须跳过开启 thinking 避免 Anthropic 400
  const skippedForProtocolSafety = applyAnthropicThinkingPayload(
    {
      model: "claude-sonnet-4-5",
      max_tokens: 8_192,
      messages: [
        { role: "user", content: [{ type: "text", text: "read a.ts" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }
      ]
    },
    {
      model: "claude-sonnet-4-5",
      thinkingConfig: {
        enabled: true,
        protocol: "anthropic_budget",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium"
      },
      thinkingEffort: "high"
    }
  );
  assert.equal(skippedForProtocolSafety.thinking, undefined);
});

test("toAnthropicMessages preserves signed thinking_blocks ahead of assistant text and tool_use", () => {
  const result = toAnthropicMessages([
    { role: "system", content: "sys" },
    { role: "user", content: "inspect file" },
    {
      role: "assistant",
      content: "Let me read it.",
      thinking_blocks: [
        { type: "thinking", thinking: "Need to inspect a.ts", signature: "sig_abc123" }
      ],
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "Read", arguments: '{"file_path":"a.ts"}' }
        }
      ]
    }
  ]);

  assert.equal(result.messages[1]?.role, "assistant");
  assert.deepEqual(result.messages[1]?.content[0], {
    type: "thinking",
    thinking: "Need to inspect a.ts",
    signature: "sig_abc123"
  });
  assert.equal(result.messages[1]?.content[1]?.type, "text");
  assert.equal(result.messages[1]?.content[2]?.type, "tool_use");
});

test("AnthropicAgentTurnProvider streams thinking, signature, text, tool_use, and usage over native SSE", async () => {
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  const sseChunks = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":120,"cache_read_input_tokens":300}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Plan: read file"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_xyz"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Reading now."}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"Glob","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"pattern\\":\\"*.ts\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":45}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ];

  let sentRequestBody = "";
  globalThis.fetch = async (_input, init) => {
    sentRequestBody = String(init?.body ?? "");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      }
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" }
    });
  };

  try {
    const provider = new AnthropicAgentTurnProvider({
      baseUrl: "https://api.anthropic.com",
      apiKey: "test-key",
      model: "claude-sonnet-4-5",
      timeoutMs: 5_000
    });

    const streamEventTypes: string[] = [];
    let finalDecision: any = null;
    for await (const event of provider.streamTurn({
      workspaceRoot: "/tmp/workspace",
      accessPermission: "workspace_only",
      prompt: {
        systemPrompt: "sys",
        iterationNo: 1,
        tools: [
          {
            name: "Glob",
            description: "List files",
            input_schema: { type: "object", properties: { pattern: { type: "string" } } }
          }
        ],
        toolDefinitionsJson: "[]",
        availableToolNames: ["Glob"],
        queryMessages: [
          { role: "system", content: "sys" },
          { role: "user", content: "list ts files" }
        ],
        transcriptDebugText: "",
        compacted: false
      }
    })) {
      if (event.type === "stream_event") {
        streamEventTypes.push(event.event.type);
      } else if (event.type === "decision") {
        finalDecision = event.decision;
      }
    }

    assert.match(sentRequestBody, /"stream":true/);
    assert.ok(streamEventTypes.includes("thought_delta"));
    assert.ok(streamEventTypes.includes("text_delta"));
    assert.ok(streamEventTypes.includes("tool_call_delta"));
    assert.ok(streamEventTypes.includes("completed"));
    assert.ok(finalDecision);
    assert.equal(finalDecision.finishReason, "tool_calls");
    assert.equal(finalDecision.thought, "Plan: read file");
    assert.equal(finalDecision.assistantText, "Reading now.");
    assert.equal(finalDecision.toolCalls?.length, 1);
    assert.equal(finalDecision.toolCalls?.[0]?.id, "toolu_1");
    assert.deepEqual(finalDecision.usage, {
      inputTokens: 420,
      outputTokens: 45,
      cacheCreationInputTokens: undefined,
      cacheReadInputTokens: 300
    });
    const thinkingBlock = finalDecision.blocks?.find((b: any) => b.type === "thinking");
    assert.equal(thinkingBlock?.signature, "sig_xyz");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("AnthropicAgentTurnProvider classifies 400 context overflow as non-retryable context overflow error", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "prompt is too long: 210000 tokens > 200000 maximum"
        }
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );

  try {
    const provider = new AnthropicAgentTurnProvider({
      baseUrl: "https://api.anthropic.com",
      apiKey: "test-key",
      model: "claude-sonnet-4-5",
      timeoutMs: 5_000
    });
    await assert.rejects(
      () =>
        provider.runTurn({
          workspaceRoot: "/tmp/workspace",
          accessPermission: "workspace_only",
          prompt: {
            systemPrompt: "sys",
            iterationNo: 1,
            tools: [],
            toolDefinitionsJson: "[]",
            availableToolNames: [],
            queryMessages: [{ role: "user", content: "hi" }],
            transcriptDebugText: "",
            compacted: false
          }
        }),
      (err: unknown) =>
        err instanceof ModelRequestError &&
        err.statusCode === 400 &&
        err.isContextOverflow === true &&
        err.isRetryable === false
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("applyAnthropicThinkingPayload raises adaptive max_tokens, caps opus-4-1 at 32K, and respects explicit smaller max_tokens", () => {
  const adaptiveHigh = applyAnthropicThinkingPayload(
    {
      model: "claude-opus-4-6",
      max_tokens: 8_192,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }]
    },
    {
      model: "claude-opus-4-6",
      thinkingConfig: {
        enabled: true,
        protocol: "anthropic_adaptive",
        supportedEfforts: ["low", "medium", "high", "max"],
        defaultEffort: "medium"
      },
      thinkingEffort: "high"
    }
  );
  assert.equal(adaptiveHigh.max_tokens, 16_384);
  assert.deepEqual(adaptiveHigh.thinking, { type: "adaptive" });

  const opus41Max = applyAnthropicThinkingPayload(
    {
      model: "claude-opus-4-1-20250805",
      max_tokens: 8_192,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }]
    },
    {
      model: "claude-opus-4-1-20250805",
      thinkingConfig: {
        enabled: true,
        protocol: "anthropic_budget",
        supportedEfforts: ["low", "medium", "high", "max"],
        defaultEffort: "medium",
        budgetTokens: { max: 48_000 }
      },
      thinkingEffort: "max"
    }
  );
  assert.equal(opus41Max.max_tokens, 32_000);
  assert.deepEqual(opus41Max.thinking, { type: "enabled", budget_tokens: 27_904 });

  const explicitSmall = applyAnthropicThinkingPayload(
    {
      model: "claude-sonnet-4-5",
      max_tokens: 4_096,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }]
    },
    {
      model: "claude-sonnet-4-5",
      thinkingConfig: {
        enabled: true,
        protocol: "anthropic_budget",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        budgetTokens: { high: 16_000 }
      },
      thinkingEffort: "high"
    }
  );
  assert.equal(explicitSmall.max_tokens, 4_096);
});

test("toAnthropicMessages caches large secondary static system notes (>= 512 chars)", () => {
  const largeNotes = "S".repeat(600);
  const projected = toAnthropicMessages(
    [
      { role: "system", content: "base system prompt" },
      { role: "system", content: largeNotes },
      { role: "user", content: "hello" }
    ],
    { enablePromptCaching: true }
  );

  assert.equal(projected.system?.length, 2);
  assert.deepEqual(projected.system?.[0]?.cache_control, { type: "ephemeral" });
  assert.deepEqual(projected.system?.[1]?.cache_control, { type: "ephemeral" });
});

test("AnthropicAgentTurnProvider omits anthropic-beta cache header when sendPromptCacheBeta is false", async () => {
  const originalFetch = globalThis.fetch;
  let capturedHeaders: Record<string, string> = {};
  globalThis.fetch = async (_input, init) => {
    capturedHeaders = (init?.headers as Record<string, string>) ?? {};
    return new Response(
      JSON.stringify({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn"
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const provider = new AnthropicAgentTurnProvider({
      baseUrl: "https://api.anthropic.com",
      apiKey: "test-key",
      model: "claude-sonnet-4-5",
      timeoutMs: 5_000,
      enablePromptCaching: true,
      sendPromptCacheBeta: false
    });
    const text = await provider.generateText({
      workspaceRoot: "/tmp/workspace",
      messages: [{ role: "user", content: "ping" }]
    });
    assert.equal(text, "ok");
    assert.equal(capturedHeaders["anthropic-beta"], undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
