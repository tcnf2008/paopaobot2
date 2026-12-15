import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatToolExecutionErrorForUser,
  applyToolResultBudget,
  applyTurnAggregateBudget,
  getDefaultToolTimeoutMs,
  DEFAULT_TOOL_EXECUTION_TIMEOUT_MS,
  LONG_RUNNING_TOOL_EXECUTION_TIMEOUT_MS,
  TOOL_RESULT_BUDGET_MAX_TOKENS,
  TOOL_RESULT_BUDGET_HEAD_CHARS,
  TOOL_RESULT_BUDGET_TAIL_CHARS,
  BASH_TOOL_RESULT_BUDGET_HEAD_CHARS,
  BASH_TOOL_RESULT_BUDGET_TAIL_CHARS
} from "./ToolExecutionPipeline.ts";
import { ArtifactStore } from "../persistence/ArtifactStore.ts";
import { StorageLayout } from "../persistence/storageLayout.ts";

test("formatToolExecutionErrorForUser appends nested cause details", () => {
  const cause = Object.assign(
    new Error("Client network socket disconnected before secure TLS connection was established"),
    { code: "ECONNRESET" }
  );
  const error = new Error("fetch failed", { cause });

  assert.equal(
    formatToolExecutionErrorForUser(error, "WebFetch"),
    "fetch failed: ECONNRESET: Client network socket disconnected before secure TLS connection was established"
  );
});

test("formatToolExecutionErrorForUser avoids duplicating the same cause text", () => {
  const error = new Error("Fetched page is too large to process.", {
    cause: new Error("Fetched page is too large to process.")
  });

  assert.equal(
    formatToolExecutionErrorForUser(error, "WebFetch"),
    "Fetched page is too large to process."
  );
});

test("formatToolExecutionErrorForUser falls back to a generic tool failure message", () => {
  assert.equal(formatToolExecutionErrorForUser("boom", "WebFetch"), "Tool WebFetch failed.");
});

test("applyToolResultBudget preserves small tool output within budget", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-test-"));
  const storageLayout = new StorageLayout({
    dataRoot: tmpDir,
    skillsRoot: path.join(tmpDir, "skills"),
    workspaceIdFromRoot: () => "ws_test"
  });
  let idCounter = 0;
  const artifactStore = new ArtifactStore({
    createId: (prefix) => `${prefix}_${++idCounter}`,
    storageLayout
  });

  const rawOutput = "short tool result under budget";
  const outcome = applyToolResultBudget({
    rawOutputText: rawOutput,
    toolName: "Read",
    artifactStore,
    workspaceRoot: tmpDir,
    sessionId: "s_1"
  });

  assert.equal(outcome.isBudgetTruncated, false);
  assert.equal(outcome.outputText, rawOutput);
  assert.equal(outcome.persistedArtifact, null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("applyToolResultBudget preserves Read tool output under 50,000 chars / 20,000 tokens", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-test-"));
  const storageLayout = new StorageLayout({
    dataRoot: tmpDir,
    skillsRoot: path.join(tmpDir, "skills"),
    workspaceIdFromRoot: () => "ws_test"
  });
  let idCounter = 0;
  const artifactStore = new ArtifactStore({
    createId: (prefix) => `${prefix}_${++idCounter}`,
    storageLayout
  });

  // 35,000 字符的源码内容（常规工具会被截断，但 Read 工具应放宽到 50,000 字符）
  const readContent = "// line\n".repeat(4_500);
  assert.ok(readContent.length > 30_000 && readContent.length < 50_000);

  const outcome = applyToolResultBudget({
    rawOutputText: readContent,
    toolName: "Read",
    artifactStore,
    workspaceRoot: tmpDir,
    sessionId: "s_1"
  });

  assert.equal(outcome.isBudgetTruncated, false);
  assert.equal(outcome.outputText, readContent);
  assert.equal(outcome.persistedArtifact, null);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("applyToolResultBudget performs line-boundary-aware truncation when Read exceeds 50,000 chars", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-test-"));
  const storageLayout = new StorageLayout({
    dataRoot: tmpDir,
    skillsRoot: path.join(tmpDir, "skills"),
    workspaceIdFromRoot: () => "ws_test"
  });
  let idCounter = 0;
  const artifactStore = new ArtifactStore({
    createId: (prefix) => `${prefix}_${++idCounter}`,
    storageLayout
  });

  // 超过 50,000 字符的源码
  const lines: string[] = [];
  for (let i = 1; i <= 2_500; i += 1) {
    lines.push(`const variable_${i} = "value_${i}";`);
  }
  const hugeCode = lines.join("\n");
  assert.ok(hugeCode.length > 55_000);

  const outcome = applyToolResultBudget({
    rawOutputText: hugeCode,
    toolName: "Read",
    artifactStore,
    workspaceRoot: tmpDir,
    sessionId: "s_1"
  });

  assert.equal(outcome.isBudgetTruncated, true);
  assert.ok(outcome.persistedArtifact);
  assert.ok(outcome.outputText.includes("工具输出超出即时预算"));

  // 校验头部和尾部都在整行换行处断开，不会切在标识符中间
  const [headPart, tailPart] = outcome.outputText.split(/... \[工具输出超出即时预算.*?\] .../);
  assert.ok(headPart);
  assert.ok(tailPart);
  // headPart 必须以换行符或完整语句结尾
  assert.ok(headPart.trimEnd().endsWith(";"));
  // tailPart 必须以完整语句开头
  assert.ok(tailPart.trimStart().startsWith("const variable_"));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("applyToolResultBudget truncates output exceeding 3000 tokens and persists artifact", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-test-"));
  const storageLayout = new StorageLayout({
    dataRoot: tmpDir,
    skillsRoot: path.join(tmpDir, "skills"),
    workspaceIdFromRoot: () => "ws_test"
  });
  let idCounter = 0;
  const artifactStore = new ArtifactStore({
    createId: (prefix) => `${prefix}_${++idCounter}`,
    storageLayout
  });

  // 1 token approx 4 chars, 3500 tokens approx 14000 chars
  const largeOutput = "HEAD_START_" + "A".repeat(15_000) + "_TAIL_END";
  const outcome = applyToolResultBudget({
    rawOutputText: largeOutput,
    toolName: "CustomTool",
    artifactStore,
    workspaceRoot: tmpDir,
    sessionId: "s_1"
  });

  assert.equal(outcome.isBudgetTruncated, true);
  assert.ok(outcome.persistedArtifact);
  assert.ok(fs.existsSync(outcome.persistedArtifact.storageUri));
  assert.equal(fs.readFileSync(outcome.persistedArtifact.storageUri, "utf8"), largeOutput);

  // Check truncation formatting: head 1500 + notice + tail 500
  assert.ok(outcome.outputText.startsWith("HEAD_START_"));
  assert.ok(outcome.outputText.endsWith("_TAIL_END"));
  assert.ok(outcome.outputText.includes("工具输出超出即时预算"));
  assert.ok(outcome.outputText.includes(outcome.persistedArtifact.storageUri));
  assert.equal(outcome.outputText.slice(0, TOOL_RESULT_BUDGET_HEAD_CHARS), largeOutput.slice(0, TOOL_RESULT_BUDGET_HEAD_CHARS));
  assert.equal(outcome.outputText.slice(-TOOL_RESULT_BUDGET_TAIL_CHARS), largeOutput.slice(-TOOL_RESULT_BUDGET_TAIL_CHARS));

  // 新增测试：针对 Bash 工具的专用配比，尾部优先保留 4000 字符用于报错与堆栈查看
  const bashLargeOutput = "BASH_START_" + "B".repeat(25_000) + "_TEST_FAILURE_STACK_TAIL";
  const bashOutcome = applyToolResultBudget({
    rawOutputText: bashLargeOutput,
    toolName: "Bash",
    artifactStore,
    workspaceRoot: tmpDir,
    sessionId: "s_1"
  });

  assert.equal(bashOutcome.isBudgetTruncated, true);
  assert.equal(
    bashOutcome.outputText.slice(0, BASH_TOOL_RESULT_BUDGET_HEAD_CHARS),
    bashLargeOutput.slice(0, BASH_TOOL_RESULT_BUDGET_HEAD_CHARS)
  );
  assert.equal(
    bashOutcome.outputText.slice(-BASH_TOOL_RESULT_BUDGET_TAIL_CHARS),
    bashLargeOutput.slice(-BASH_TOOL_RESULT_BUDGET_TAIL_CHARS)
  );
  assert.ok(bashOutcome.outputText.includes("_TEST_FAILURE_STACK_TAIL"));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("applyTurnAggregateBudget tightens parallel tool results when combined tokens exceed turn limit", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aggregate-budget-test-"));
  const storageLayout = new StorageLayout({
    dataRoot: tmpDir,
    skillsRoot: path.join(tmpDir, "skills"),
    workspaceIdFromRoot: () => "ws_test"
  });
  let idCounter = 0;
  const artifactStore = new ArtifactStore({
    createId: (prefix) => `${prefix}_${++idCounter}`,
    storageLayout
  });

  // 4 个 Read 输出，每个约 12,000 tokens（单条均低于 Read 的 20,000 上限，但合计 ~48,000 > 32,000）
  const chunk = "const line = 'abcdefghij';\n".repeat(1_800);
  const makePrepared = (idx: number) => {
    const budget = applyToolResultBudget({
      rawOutputText: chunk,
      toolName: "Read",
      artifactStore,
      workspaceRoot: tmpDir,
      sessionId: "s_agg"
    });
    return {
      status: "success" as const,
      execution: {
        plan: {
          toolName: "Read" as const,
          input: { file_path: `/tmp/file_${idx}.ts` },
          inputJson: `{"file_path":"/tmp/file_${idx}.ts"}`,
          inputSummary: `/tmp/file_${idx}.ts`,
          stepTitle: `Read ${idx}`
        },
        toolCallId: `call_${idx}`,
        assistantText: null,
        trace: null
      },
      result: {
        rawOutputText: chunk,
        preview: chunk.slice(0, 200),
        mimeType: "text/plain",
        llmContent: {}
      } as any,
      budget,
      persisted: budget.persistedArtifact,
      durationMs: 10
    };
  };

  const results = [makePrepared(1), makePrepared(2), makePrepared(3), makePrepared(4)];
  assert.equal(results.every((r) => !r.budget.isBudgetTruncated), true);

  const tightened = applyTurnAggregateBudget({
    results,
    artifactStore,
    workspaceRoot: tmpDir,
    sessionId: "s_agg",
    maxAggregateTokens: 16_000
  });

  assert.equal(tightened.every((r) => r.status === "success" && r.budget.isBudgetTruncated), true);
  assert.equal(tightened.every((r) => r.status === "success" && Boolean(r.persisted)), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("getDefaultToolTimeoutMs distinguishes standard and long-running tools", () => {
  assert.equal(getDefaultToolTimeoutMs("Read"), DEFAULT_TOOL_EXECUTION_TIMEOUT_MS);
  assert.equal(getDefaultToolTimeoutMs("Bash"), LONG_RUNNING_TOOL_EXECUTION_TIMEOUT_MS);
  assert.equal(getDefaultToolTimeoutMs("Subagent"), LONG_RUNNING_TOOL_EXECUTION_TIMEOUT_MS);
});

test("applyTurnAggregateBudget respects CJK token density and water-filling quota", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aggregate-cjk-test-"));
  const storageLayout = new StorageLayout({
    dataRoot: tmpDir,
    skillsRoot: path.join(tmpDir, "skills"),
    workspaceIdFromRoot: () => "ws_test"
  });
  let idCounter = 0;
  const artifactStore = new ArtifactStore({
    createId: (prefix) => `${prefix}_${++idCounter}`,
    storageLayout
  });

  // 6 个纯中文结果，每个 10,000 汉字（约 7,500 tokens，合计 ~45,000 > 32,000）
  const cjkBody = "这是一段用于测试中文聚合预算密度的长文本内容。\n".repeat(420);
  const makePrepared = (idx: number, raw: string) => {
    const budget = applyToolResultBudget({
      rawOutputText: raw,
      toolName: "Read",
      artifactStore,
      workspaceRoot: tmpDir,
      sessionId: "s_cjk"
    });
    return {
      status: "success" as const,
      execution: {
        plan: {
          toolName: "Read" as const,
          input: { file_path: `/tmp/cjk_${idx}.md` },
          inputJson: `{"file_path":"/tmp/cjk_${idx}.md"}`,
          inputSummary: `/tmp/cjk_${idx}.md`,
          stepTitle: `Read ${idx}`
        },
        toolCallId: `cjk_${idx}`,
        assistantText: null,
        trace: null
      },
      result: {
        rawOutputText: raw,
        preview: raw.slice(0, 200),
        mimeType: "text/plain",
        llmContent: {}
      } as any,
      budget,
      persisted: budget.persistedArtifact,
      durationMs: 10
    };
  };

  const results = [1, 2, 3, 4, 5, 6].map((idx) => makePrepared(idx, cjkBody));
  const tightened = applyTurnAggregateBudget({
    results,
    artifactStore,
    workspaceRoot: tmpDir,
    sessionId: "s_cjk",
    maxAggregateTokens: 24_000
  });

  assert.equal(tightened.every((r) => r.status === "success" && r.budget.isBudgetTruncated), true);
  // 截断后每个中文结果的实际字符数必须明显小于原文（约 ~4,500 字符以内，而非英文密度下的 14,000 字符）
  for (const item of tightened) {
    assert.equal(item.status, "success");
    if (item.status === "success") {
      assert.ok(item.budget.outputText.length < cjkBody.length * 0.65);
    }
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("applyToolResultBudget gives rich-content tools (Subagent/SkillLoad/WebFetch/Grep) expanded budget for CJK outputs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rich-budget-test-"));
  const storageLayout = new StorageLayout({
    dataRoot: tmpDir,
    skillsRoot: path.join(tmpDir, "skills"),
    workspaceIdFromRoot: () => "ws_test"
  });
  let idCounter = 0;
  const artifactStore = new ArtifactStore({
    createId: (prefix) => `${prefix}_${++idCounter}`,
    storageLayout
  });

  // 6,000 个中文字符约 4,500 tokens（超过默认 3,000 tokens 但在 10,000 tokens 放宽预算内）
  const cjkReport = "子代理调研报告结论：".repeat(600);
  for (const toolName of ["Subagent", "SkillLoad", "WebFetch", "Grep", "WebSearch"]) {
    const outcome = applyToolResultBudget({
      rawOutputText: cjkReport,
      toolName,
      artifactStore,
      workspaceRoot: tmpDir,
      sessionId: "s_rich"
    });
    assert.equal(outcome.isBudgetTruncated, false, `${toolName} should not truncate 6000 CJK chars`);
    assert.equal(outcome.outputText, cjkReport);
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
