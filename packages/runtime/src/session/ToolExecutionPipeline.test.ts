import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatToolExecutionErrorForUser,
  applyToolResultBudget,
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
