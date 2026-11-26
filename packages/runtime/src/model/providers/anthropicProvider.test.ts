import assert from "node:assert/strict";
import test from "node:test";
import {
  applyAnthropicThinkingPayload,
  toAnthropicMessages,
  readAnthropicAgentTurnConfig,
  sanitizeAnthropicJsonForLog
} from "./anthropicProvider.ts";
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

test("applyAnthropicThinkingPayload clamps budget_tokens below max_tokens and supports adaptive effort", () => {
  const clamped = applyAnthropicThinkingPayload(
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
  assert.deepEqual(clamped.thinking, { type: "enabled", budget_tokens: 7_168 });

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
