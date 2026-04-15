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
