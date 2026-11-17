import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MemoryStore,
  scoreMemory,
  tokenizeQueryForSearch
} from "./MemoryStore.ts";
import { StorageLayout } from "./storageLayout.ts";
import type { MemoryTopic } from "../memory/types.ts";

test("tokenizeQueryForSearch supports English, code identifiers, and Chinese text", () => {
  const englishTokens = tokenizeQueryForSearch("fix authentication api_key error");
  assert.ok(englishTokens.includes("authentication"));
  assert.ok(englishTokens.includes("api_key"));
  assert.ok(englishTokens.includes("error"));

  const chineseTokens = tokenizeQueryForSearch("用户登录鉴权规则与退款流程");
  // 必须成功分出中文词或字段，不能全为空
  assert.ok(chineseTokens.length > 0, "Chinese query should yield non-empty tokens");
  assert.ok(
    chineseTokens.some((t) => t.includes("登录") || t.includes("鉴权") || t.includes("退款")),
    "Should extract core Chinese keywords"
  );

  const mixedTokens = tokenizeQueryForSearch("优化 React 状态同步性能");
  assert.ok(mixedTokens.includes("react"));
  assert.ok(mixedTokens.some((t) => t.includes("状态") || t.includes("性能")));
});

test("scoreMemory accurately scores Chinese topics and matches keywords", () => {
  const authTopic: MemoryTopic = {
    slug: "auth-rules",
    title: "用户登录与鉴权规则",
    description: "涉及 JWT 签名、Token 过期以及重试机制",
    type: "project",
    content: "系统要求在登录时使用 RSA 非对称加密传输密码，鉴权失败后触发 401 拦截器。",
    filePath: "/tmp/auth-rules.md",
    updatedAt: "2026-04-20T10:00:00.000Z",
    scope: "project",
    agentType: null
  };

  const paymentTopic: MemoryTopic = {
    slug: "payment-flow",
    title: "支付网关与退款流程",
    description: "接入支付宝与微信支付订单链路",
    type: "project",
    content: "回调地址校验与防重放机制说明。",
    filePath: "/tmp/payment-flow.md",
    updatedAt: "2026-04-20T10:00:00.000Z",
    scope: "project",
    agentType: null
  };

  const authScore = scoreMemory("用户登录鉴权", authTopic);
  const paymentScore = scoreMemory("用户登录鉴权", paymentTopic);

  assert.ok(authScore > 0, "Chinese search query should score > 0 on matching topic");
  assert.ok(authScore > paymentScore, "Matching topic should score strictly higher than unrelated topic");

  const refundScore = scoreMemory("退款流程", paymentTopic);
  assert.ok(refundScore > 0, "Refund query should match paymentTopic");
});

test("MemoryStore.searchMemories retrieves matching Chinese memory topic correctly", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-memory-test-"));
  try {
    const layout = new StorageLayout({
      dataRoot: tempDir,
      workspaceIdFromRoot: (root) => path.basename(root)
    });
    const store = new MemoryStore({
      storageLayout: layout,
      nowIso: () => new Date().toISOString()
    });
    const workspaceRoot = path.join(tempDir, "workspace");
    fs.mkdirSync(workspaceRoot, { recursive: true });

    store.upsertMemory(workspaceRoot, {
      title: "数据库连接与连接池配置",
      slug: "db-pool-config",
      type: "project",
      description: "MySQL HikariCP 连接池最大连接数与超时时间",
      content: "HikariCP 推荐 maximumPoolSize=10，connectionTimeout=30000ms。",
      action: "create",
      scope: "project"
    });

    store.upsertMemory(workspaceRoot, {
      title: "前端状态管理规范",
      slug: "frontend-state",
      type: "project",
      description: "使用 Zustand 管理全局会话和任务状态",
      content: "状态必须按切片管理，避免无意义的组件重渲染。",
      action: "create",
      scope: "project"
    });

    const results = store.searchMemories(workspaceRoot, "MySQL 连接池配置", {
      scope: "project"
    });

    assert.equal(results.length, 1);
    assert.equal(results[0]?.slug, "db-pool-config");
    assert.equal(results[0]?.title, "数据库连接与连接池配置");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("tokenizeQueryForSearch robustly handles punctuation, symbols, null/undefined, and avoids false 2-grams", () => {
  // 1. 防御 null / undefined / 空输入
  assert.deepEqual(tokenizeQueryForSearch(null as unknown as string), []);
  assert.deepEqual(tokenizeQueryForSearch(undefined as unknown as string), []);
  assert.deepEqual(tokenizeQueryForSearch("   "), []);

  // 2. 纯符号不会产生有效 token，避免 Markdown frontmatter '---' 或省略号 '...' 泛匹配
  const symbolTokens = tokenizeQueryForSearch("... --- /// === ***");
  assert.equal(symbolTokens.length, 0, "Pure symbol strings should not produce tokens");

  // 3. 英文单字母如 'a' 不会被放行，避免全库泛匹配
  const singleLetterTokens = tokenizeQueryForSearch("fix a bug");
  assert.ok(!singleLetterTokens.includes("a"), "Single-letter English words should be dropped");
  assert.ok(singleLetterTokens.includes("fix"));
  assert.ok(singleLetterTokens.includes("bug"));

  // 4. 中文标点隔开的词汇不会跨越标点产生虚假 2-gram
  const punctuatedTokens = tokenizeQueryForSearch("用户，登录；鉴权！");
  assert.ok(!punctuatedTokens.includes("户登"), "Should not form 2-gram across comma");
  assert.ok(!punctuatedTokens.includes("录鉴"), "Should not form 2-gram across semicolon");
  assert.ok(punctuatedTokens.includes("用户"));
  assert.ok(punctuatedTokens.includes("登录"));
  assert.ok(punctuatedTokens.includes("鉴权"));
});
