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
    createdAt: "2026-04-20T10:00:00.000Z",
    updatedAt: "2026-04-20T10:00:00.000Z",
    lastVerifiedAt: "2026-04-20T10:00:00.000Z",
    expiresAt: null,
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
    createdAt: "2026-04-20T10:00:00.000Z",
    updatedAt: "2026-04-20T10:00:00.000Z",
    lastVerifiedAt: "2026-04-20T10:00:00.000Z",
    expiresAt: null,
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

test("MemoryStore preserves createdAt, updates lastVerifiedAt, supports deleteMemory and pruneExpiredMemories", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-memory-lifecycle-"));
  let currentNow = "2026-12-01T10:00:00.000Z";
  try {
    const layout = new StorageLayout({
      dataRoot: tempDir,
      workspaceIdFromRoot: (root) => path.basename(root)
    });
    const store = new MemoryStore({
      storageLayout: layout,
      nowIso: () => currentNow
    });
    const workspaceRoot = path.join(tempDir, "workspace");
    fs.mkdirSync(workspaceRoot, { recursive: true });

    const created = store.upsertMemory(workspaceRoot, {
      action: "create",
      slug: "db-migration-lesson",
      title: "迁移测试必须连真实数据库",
      description: "避免 mock 掩盖 schema 回归",
      type: "lesson",
      content: "**结论**：不要在迁移单测里 mock 数据库。"
    });
    assert.equal(created?.createdAt, "2026-12-01T10:00:00.000Z");
    assert.equal(created?.lastVerifiedAt, "2026-12-01T10:00:00.000Z");

    // 10 天后更新，应保留原 createdAt 并刷新 updatedAt / lastVerifiedAt
    currentNow = "2026-12-11T10:00:00.000Z";
    const updated = store.upsertMemory(workspaceRoot, {
      action: "update",
      slug: "db-migration-lesson",
      title: "迁移测试必须连真实数据库",
      description: "避免 mock 掩盖 schema 回归",
      type: "lesson",
      content: "**结论**：不要在迁移单测里 mock 数据库，使用 testcontainers。"
    });
    assert.equal(updated?.createdAt, "2026-12-01T10:00:00.000Z");
    assert.equal(updated?.updatedAt, "2026-12-11T10:00:00.000Z");
    assert.equal(updated?.lastVerifiedAt, "2026-12-11T10:00:00.000Z");

    // 写入一条已过期的 project 约束，确认搜索自动过滤且 pruneExpiredMemories 能清理
    store.upsertMemory(workspaceRoot, {
      action: "create",
      slug: "release-freeze",
      title: "发布冻结窗口",
      description: "12 月初发布冻结",
      type: "project",
      expiresAt: "2026-12-05",
      content: "非关键变更暂停合并。"
    });
    const searchExpired = store.searchMemories(workspaceRoot, "发布冻结", { scope: "project" });
    assert.equal(searchExpired.length, 0, "Expired project memory should not be returned in search");

    const pruned = store.pruneExpiredMemories(workspaceRoot, { scope: "project" });
    assert.deepEqual(pruned, ["release-freeze"]);
    assert.equal(store.readMemory(workspaceRoot, "release-freeze", { scope: "project" }), null);

    // 软删 lesson，验证 .trash 存在且索引已同步移除
    const deleted = store.deleteMemory(workspaceRoot, "db-migration-lesson", { scope: "project" }, "no longer needed");
    assert.ok(deleted);
    assert.ok(fs.existsSync(deleted.trashPath));
    assert.equal(store.readMemory(workspaceRoot, "db-migration-lesson", { scope: "project" }), null);
    const index = store.readIndex(workspaceRoot, { scope: "project" }) ?? "";
    assert.ok(!index.includes("db-migration-lesson.md"));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("MemoryStore offline consolidation rewrite/merge preserves lastVerifiedAt, createdAt, and expiresAt", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-memory-consolidate-"));
  let currentNow = "2026-10-01T00:00:00.000Z";
  try {
    const layout = new StorageLayout({
      dataRoot: tempDir,
      workspaceIdFromRoot: (root) => path.basename(root)
    });
    const store = new MemoryStore({
      storageLayout: layout,
      nowIso: () => currentNow
    });
    const workspaceRoot = path.join(tempDir, "workspace");
    fs.mkdirSync(workspaceRoot, { recursive: true });

    store.upsertMemory(workspaceRoot, {
      action: "create",
      slug: "old-lesson-a",
      title: "Old Lesson A",
      description: "First old lesson",
      type: "lesson",
      expiresAt: "2026-12-20",
      content: "Lesson A body."
    });

    currentNow = "2026-10-15T00:00:00.000Z";
    store.upsertMemory(workspaceRoot, {
      action: "create",
      slug: "old-lesson-b",
      title: "Old Lesson B",
      description: "Second old lesson",
      type: "lesson",
      expiresAt: "2026-12-31",
      content: "Lesson B body."
    });

    // 两个月后执行离线合并，不应把 lastVerifiedAt 刷成 2026-12-09
    currentNow = "2026-12-09T00:00:00.000Z";
    store.applyConsolidationProposals(
      workspaceRoot,
      [
        {
          action: "merge",
          sourceSlugs: ["old-lesson-a", "old-lesson-b"],
          targetSlug: "merged-old-lessons",
          title: "Merged Old Lessons",
          description: "Combined lessons",
          type: "lesson",
          content: "Combined A + B."
        }
      ],
      { scope: "project" },
      { source: "dream" }
    );

    const merged = store.readMemory(workspaceRoot, "merged-old-lessons", { scope: "project" });
    assert.ok(merged);
    assert.equal(merged.createdAt, "2026-10-01T00:00:00.000Z");
    assert.equal(merged.lastVerifiedAt, "2026-10-15T00:00:00.000Z");
    assert.equal(merged.expiresAt, "2026-12-20");
    assert.equal(merged.updatedAt, "2026-12-09T00:00:00.000Z");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
