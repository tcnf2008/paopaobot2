import test from "node:test";
import assert from "node:assert/strict";
import {
  QueryLoop,
  inferWebFetchExtractionMode,
  shouldRewriteBrowserOpenToWebFetch
} from "./QueryLoop.ts";

test("QueryLoop rewrites content-fetch BrowserOpen requests to WebFetch", () => {
  assert.equal(
    shouldRewriteBrowserOpenToWebFetch(
      {
        toolName: "BrowserOpen",
        input: {
          url: "https://www.qq.com"
        },
        inputJson: "{\"url\":\"https://www.qq.com\"}",
        inputSummary: "https://www.qq.com",
        stepTitle: "Open browser page"
      },
      "请拉取腾讯首页的内容"
    ),
    true
  );
});

test("QueryLoop keeps BrowserOpen for explicit browser interaction tasks", () => {
  assert.equal(
    shouldRewriteBrowserOpenToWebFetch(
      {
        toolName: "BrowserOpen",
        input: {
          url: "https://www.qq.com"
        },
        inputJson: "{\"url\":\"https://www.qq.com\"}",
        inputSummary: "https://www.qq.com",
        stepTitle: "Open browser page"
      },
      "请打开腾讯首页并截图"
    ),
    false
  );
});

test("inferWebFetchExtractionMode prefers portal for homepage fetches", () => {
  assert.equal(
    inferWebFetchExtractionMode("https://www.qq.com", "请拉取腾讯首页的内容"),
    "portal"
  );
  assert.equal(
    inferWebFetchExtractionMode("https://example.com/article/123", "请抓取这篇文章内容"),
    "article"
  );
});

test("QueryLoop uses the required model retry backoff schedule", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map((attempt) => QueryLoop.getModelRetryDelayMs(attempt)),
    [3_000, 4_000, 5_000, 6_000, 10_000, null]
  );
});

test("QueryLoop ignores invalid retry counts", () => {
  assert.equal(QueryLoop.getModelRetryDelayMs(0), null);
  assert.equal(QueryLoop.getModelRetryDelayMs(-1), null);
  assert.equal(QueryLoop.getModelRetryDelayMs(Number.NaN), null);
});

test("QueryLoop.enforceCompactionSummaryTokenLimit enforces 2000 tokens limit", () => {
  const shortSummary = "短期关键决策与状态";
  assert.equal(QueryLoop.enforceCompactionSummaryTokenLimit(shortSummary), shortSummary);

  // 1 token approx 4 chars, 2500 tokens approx 10000 chars
  const hugeSummary = "HEAD_START_" + "S".repeat(12_000) + "_TAIL_END";
  const limited = QueryLoop.enforceCompactionSummaryTokenLimit(hugeSummary);
  assert.ok(limited.length <= 8_500);
  assert.ok(limited.includes("已自动精炼修剪"));
  assert.ok(limited.startsWith("HEAD_START_"));
  assert.ok(limited.endsWith("_TAIL_END"));
});

test("QueryLoop.resolveCompactedSummaryText preserves self-contained model summary", () => {
  const previousCompaction: any = {
    summaryText: "旧历史摘要：已初始化数据库"
  };

  // 模型生成的自包含二阶重总结
  const newHierarchicalSummary = "二阶全局摘要：已初始化数据库，并完成了用户认证接口开发";
  const resolved = QueryLoop.resolveCompactedSummaryText(newHierarchicalSummary, previousCompaction);

  // 应该直接使用模型重总结的结果，而不是简单机械拼接旧摘要
  assert.equal(resolved, newHierarchicalSummary);
});

test("QueryLoop.resolveCompactedSummaryText joins fallback summary when model summary is absent", () => {
  const previousCompaction: any = {
    summaryText: "旧历史摘要：已初始化数据库"
  };

  const fallbackSummary = "更早的 transcript 摘要：\n[5] user/text: hello";
  const resolved = QueryLoop.resolveCompactedSummaryText(fallbackSummary, previousCompaction);

  assert.ok(resolved.includes("旧历史摘要：已初始化数据库"));
  assert.ok(resolved.includes("更早的 transcript 摘要："));
});

test("QueryLoop.enforceCompactionSummaryTokenLimit aligns with paragraph or line boundaries", () => {
  const paragraphs: string[] = [];
  for (let i = 1; i <= 400; i += 1) {
    paragraphs.push(`【阶段 ${i}】：完成了模块 ${i} 的设计与实现，经过验证符合预期。`);
  }
  const fullText = paragraphs.join("\n\n");
  const limited = QueryLoop.enforceCompactionSummaryTokenLimit(fullText);

  assert.ok(limited.includes("已自动精炼修剪"));
  const [head, tail] = limited.split(/\n\n\.\.\. \[.*?\] \.\.\.\n\n/);
  assert.ok(head);
  assert.ok(tail);
  // 头部必须完整结束于句子句号或行尾，不会截断在文字中间
  assert.ok(head.endsWith("。") || head.endsWith("预期。"));
  // 尾部必须完整起始于段落标题
  assert.ok(tail.startsWith("【阶段"));
});

test("QueryLoop.resolveCompactedSummaryText avoids duplicate concatenation when already present", () => {
  const previousCompaction: any = {
    summaryText: "旧历史摘要：已初始化数据库"
  };

  // 如果 fallbackSummary 已经包含了旧历史摘要，不应重复在最前面再加一遍
  const alreadyCombinedFallback = "旧历史摘要：已初始化数据库\n\n更早的 transcript 摘要：\n[6] user/text: update";
  const resolved = QueryLoop.resolveCompactedSummaryText(alreadyCombinedFallback, previousCompaction);

  const count = (resolved.match(/旧历史摘要：已初始化数据库/g) || []).length;
  assert.equal(count, 1);
});
