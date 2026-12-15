import test from "node:test";
import assert from "node:assert/strict";
import {
  ESTIMATED_TOKENS_PER_IMAGE,
  estimateQueryProtocolMessageTokens,
  estimateTextTokens
} from "./tokenBudget.ts";
import type { QueryProtocolMessage } from "../planning/prompt.ts";

test("estimateQueryProtocolMessageTokens computes reasonable tokens for multimodal image parts", () => {
  const textMessage: QueryProtocolMessage = {
    role: "user",
    content: "Please describe this image."
  };
  const textTokens = estimateQueryProtocolMessageTokens(textMessage);
  assert.equal(textTokens, estimateTextTokens("Please describe this image.") + 8);

  // 模拟一个包含巨大 Base64 数据的多模态消息（例如 2MB 图片 base64）
  const hugeBase64 = "A".repeat(2_000_000);
  const multimodalMessage: QueryProtocolMessage = {
    role: "user",
    content: [
      { type: "text", text: "Please describe this image." },
      { type: "image", mimeType: "image/png", dataBase64: hugeBase64, name: "large.png" }
    ]
  };

  const multimodalTokens = estimateQueryProtocolMessageTokens(multimodalMessage);
  // 应按固定每图 1600 tokens 计算，而不是将 200 万字符当作 50 万 token
  assert.equal(
    multimodalTokens,
    8 + estimateTextTokens("Please describe this image.") + ESTIMATED_TOKENS_PER_IMAGE
  );
  assert.ok(multimodalTokens < 2_000);
});

test("estimateTextTokens distinguishes ASCII from CJK/non-ASCII density", () => {
  // 纯 ASCII 保持 4 chars/token（100 chars -> 25 tokens）
  assert.equal(estimateTextTokens("a".repeat(100)), 25);
  // 纯中文按 ~1.33 chars/token（0.75 tokens/char）估算（100 汉字 -> 75 tokens）
  assert.equal(estimateTextTokens("中".repeat(100)), 75);
  // 中英混合
  const mixed = "const msg = '你好世界';";
  assert.ok(estimateTextTokens(mixed) > Math.ceil(mixed.length / 4));
});

test("estimateQueryProtocolMessageTokens includes attached screenshot images on tool messages", () => {
  const toolMessageWithoutImage: QueryProtocolMessage = {
    role: "tool",
    tool_call_id: "call_shot_1",
    content: "Screenshot captured."
  };
  const toolMessageWithImages: QueryProtocolMessage = {
    ...toolMessageWithoutImage,
    images: [
      { type: "image", mimeType: "image/png", dataBase64: "AAAA", name: "shot1.png" },
      { type: "image", mimeType: "image/png", dataBase64: "BBBB", name: "shot2.png" }
    ]
  };

  assert.equal(
    estimateQueryProtocolMessageTokens(toolMessageWithImages) -
      estimateQueryProtocolMessageTokens(toolMessageWithoutImage),
    2 * ESTIMATED_TOKENS_PER_IMAGE
  );
});
