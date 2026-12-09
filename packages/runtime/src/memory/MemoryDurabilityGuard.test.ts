import assert from "node:assert/strict";
import test from "node:test";
import { validateMemoryDurability } from "./MemoryDurabilityGuard.ts";

test("validateMemoryDurability rejects time-sensitive external state in non-reference memories", () => {
  const weather = validateMemoryDurability({
    location: { scope: "project" },
    type: "fact",
    title: "上海天气",
    description: "当前上海天气很热",
    content: "今天出门需要防晒。",
    source: "tool"
  });
  assert.deepEqual(weather, { ok: false, reason: "contains time-sensitive external state" });

  const headerCombined = validateMemoryDurability({
    location: { scope: "project" },
    type: "project",
    title: "Today's market",
    description: "VIX quote spiked",
    content: "Observed during morning check.",
    source: "tool"
  });
  assert.deepEqual(headerCombined, { ok: false, reason: "contains time-sensitive external state" });
});

test("validateMemoryDurability allows static reference API docs without ephemeral snapshots", () => {
  const apiRef = validateMemoryDurability({
    location: { scope: "agent", agentType: "primary" },
    type: "reference",
    title: "行情接口字段参考",
    description: "查询指数报价的静态接口说明",
    content: [
      "GET /quote 返回最新价、昨收与实时指数报价字段。",
      "字段 30 为时间戳，盘中为实时值，收盘后为当日收盘口径。"
    ].join("\n"),
    source: "tool"
  });
  assert.deepEqual(apiRef, { ok: true });
});

test("validateMemoryDurability still rejects reference memories containing concrete ephemeral snapshots", () => {
  const quoteSnapshot = validateMemoryDurability({
    location: { scope: "agent", agentType: "primary" },
    type: "reference",
    title: "行情接口核对",
    description: "核对指数报价",
    content: "2026-12-08 实时核对：上证指数 3639.59 (+1.08%)。",
    source: "tool"
  });
  assert.deepEqual(quoteSnapshot, { ok: false, reason: "contains time-sensitive external state" });

  const weatherSnapshot = validateMemoryDurability({
    location: { scope: "project" },
    type: "reference",
    title: "天气接口",
    description: "示例输出",
    content: "今天北京天气 22°C 多云",
    source: "tool"
  });
  assert.deepEqual(weatherSnapshot, { ok: false, reason: "contains time-sensitive external state" });
});

test("validateMemoryDurability does not false-positive on unrelated build time or cross-paragraph words", () => {
  const projectNote = validateMemoryDurability({
    location: { scope: "project" },
    type: "project",
    title: "打包与构建约定",
    description: "当前项目采用 pnpm workspace",
    content: "CI 打包时间约 2 分钟，日志必须输出时间戳以便排查。",
    source: "tool"
  });
  assert.deepEqual(projectNote, { ok: true });
});

test("validateMemoryDurability allows verified lesson notes mentioning exit code pitfalls while blocking raw dumps", () => {
  const validLesson = validateMemoryDurability({
    location: { scope: "project" },
    type: "lesson",
    title: "pnpm test 需在根目录运行避免 exit code 1",
    description: "子包单独跑测试会缺少环境变量",
    content: "**结论**：始终在仓库根目录运行测试。\n**原因**：子目录缺少共享配置导致退出码异常。",
    source: "tool"
  });
  assert.deepEqual(validLesson, { ok: true });

  const rawDumpLesson = validateMemoryDurability({
    location: { scope: "project" },
    type: "lesson",
    title: "临时排障输出",
    description: "原始日志",
    content: "stderr:\nError: ENOENT\n  at fs.readFileSync",
    source: "tool"
  });
  assert.deepEqual(rawDumpLesson, { ok: false, reason: "contains transient task state or command output" });
});
