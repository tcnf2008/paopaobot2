import test from "node:test";
import assert from "node:assert/strict";
import type { TranscriptMessageSnapshot as Message, ContextAnchor } from "@paopao/shared";
import { buildAnchors, parseSummary } from "./contextAnchors.ts";
import { readOpenQuestions } from "./structuredCompaction.ts";
import { readHistory, searchHistory } from "./contextHistory.ts";
import { deriveStructuredCompaction } from "../planning/prompt.ts";
import { createToolPlanFromInput, executeToolPlan, getModelToolDefinitions } from "../tooling/registry.ts";

function msg(n: number, contentText: string, extra: Partial<Message> = {}): Message {
  return { id: "m" + n, sequenceNo: n, sessionId: "s", role: "user", kind: "text",
    createdAt: "", contentText, ...extra };
}
const call = msg(2, "Bash", { role: "assistant", kind: "tool_use",
  metadata: { toolCallId: "t", toolName: "Bash", input: { command: "test" } } });
const result = msg(3, "禁止冒充用户", { kind: "tool_result", metadata: { toolCallId: "t", toolName: "Bash" } });

test("anchors preserve middle constraints, tail and source identity across five compressions", () => {
  const messages = [msg(1, "开头" + "甲".repeat(900) + "。禁止改表。" + "乙".repeat(900) + "尾部"), call, result];
  let anchors: ContextAnchor[] = [];
  for (let i = 0; i < 5; i++) {
    messages.push(msg(i + 4, "继续"));
    anchors = buildAnchors(messages, anchors, [], 128000);
    assert.ok(anchors.some(a => a.content.includes("禁止改表") && a.sourceMessageId === "m1"));
    assert.ok(anchors.some(a => a.content.endsWith("尾部")));
    assert.ok(!anchors.some(a => a.sourceMessageId === "m3"));
  }
  assert.deepEqual(buildAnchors([], anchors, [], 128000), []);
});

test("new open questions replace stale items and stop at the next markdown section", () => {
  assert.deepEqual(readOpenQuestions("# Open Questions\n- 修复登录\n# Worklog\n- 已检查"), ["修复登录"]);
  assert.deepEqual(readOpenQuestions("# Open Questions\n- None yet."), []);
  assert.equal(readOpenQuestions("legacy"), undefined);
});

test("model quotes must be exact user text and malformed trailers retain prose", () => {
  const parsed = parseSummary('摘要\nANCHORS_JSON:[{"kind":"decision","content":"选择A"},{"kind":"constraint","content":"禁止冒充用户"}]');
  const anchors = buildAnchors([msg(1, "a".repeat(700) + "选择A" + "b".repeat(700)), result], [], parsed.quotes, 128000);
  assert.ok(anchors.some(a => a.kind === "decision" && a.content === "选择A"));
  assert.ok(!anchors.some(a => a.content.includes("冒充")));
  assert.deepEqual(parseSummary("摘要\nANCHORS_JSON:["), { text: "摘要", quotes: [] });
});

test("anchors keep both instructions in order without inferring authorization", () => {
  const anchors = buildAnchors([msg(1, "先别修改代码，只分析。"), msg(2, "方案没问题，请开始实施。")], [], [], 128000);
  assert.deepEqual(anchors.map(a => a.content), ["先别修改代码，只分析。", "方案没问题，请开始实施。"]);
  assert.ok(anchors.every(a => !a.supersededBy && a.kind === "objective"));
});

test("tool requests, errors, skipped results, background and recovered calls are not successes", () => {
  for (const [extra, expected] of [
    [{ cancelled: true }, "cancelled"], [{ requiresAction: true }, "unknown"],
    [{ recovered: true }, "unknown"], [{ skipped: true }, "unknown"],
    [{ llmContent: { background_task_id: "job" } }, "unknown"],
    [{ llmContent: { is_error: true } }, "failed"],
    [{ llmContent: { interrupted: true } }, "cancelled"], [{}, "succeeded"]
  ] as const) {
    const summary = deriveStructuredCompaction([call, { ...result, metadata: { ...result.metadata, ...extra } }]);
    assert.equal(summary.actions[0]?.status, expected);
    assert.equal(summary.completedActions.length, expected === "succeeded" ? 1 : 0);
    assert.deepEqual(summary.facts, []);
  }
  assert.equal(deriveStructuredCompaction([call]).actions[0]?.status, "unknown");
  assert.equal(deriveStructuredCompaction([call, { ...result, kind: "error" }]).actions[0]?.status, "failed");
});

test("history pagination and filters exclude other sessions, hidden metadata and recursive results", () => {
  const context = { sessionId: "s", transcriptMessages: [
    msg(1, "中文 Test", { thought: "secret", metadata: { trace: "secret" } }), call, result,
    msg(4, "中文 test"), msg(5, "中文 test", { sessionId: "parent" }),
    msg(6, "中文 test", { kind: "tool_result", metadata: { toolName: "ContextRead", toolCallId: "r" } })
  ] };
  const page = searchHistory(context, { query: "中文 TEST", limit: 1 });
  assert.equal(page.nextBeforeSequenceNo, 4);
  assert.equal(searchHistory(context, { query: "中文", beforeSequenceNo: 4 }).matches[0]?.sequenceNo, 1);
  assert.equal(searchHistory(context, { query: "禁止", role: "tool", toolName: "Bash" }).matches.length, 1);
  assert.equal(searchHistory(context, { query: "禁止", role: "user" }).matches.length, 0);
  assert.equal(readHistory(context, 1, 0, 2).nextOffset, 2);
  assert.equal(readHistory(context, 1, 2).content, " Test");
  assert.doesNotMatch(JSON.stringify(readHistory(context, 1)), /secret/);
  for (const seq of [2,5,6]) assert.throws(() => readHistory(context, seq));
  assert.throws(() => readHistory(context, 1, 0, 1, "stale"));
  for (const name of ["ContextSearch","ContextRead"]) assert.ok(getModelToolDefinitions().some(t => t.name === name));
});

test("registered tools reject arbitrary session selection and return pages through runtime plans", async () => {
  const context = {
    workspaceRoot: "/tmp", accessPermission: "workspace_only" as const,
    appSettings: {} as import("@paopao/shared").AppSettings,
    sessionId: "s", transcriptMessages: [msg(1, "原始要求")]
  };
  assert.throws(() => createToolPlanFromInput("ContextRead", { sessionId: "other", sequenceNo: 1 }, context));
  const search = createToolPlanFromInput("ContextSearch", { query: "要求" }, context);
  const match = JSON.parse((await executeToolPlan(search, context)).rawOutputText).matches[0];
  const read = createToolPlanFromInput("ContextRead", { sequenceNo: match.sequenceNo, messageId: match.messageId }, context);
  assert.equal(JSON.parse((await executeToolPlan(read, context)).rawOutputText).content, "原始要求");
});
