import test from "node:test";
import assert from "node:assert/strict";
import { getAgentDefinition } from "../agents/AgentRegistry.ts";
import { buildCompactSummaryPrompt } from "./compactPrompt.ts";
import { buildMemoryExtractionPrompt } from "./memoryExtractionPrompt.ts";
import { buildQueryTurnPrompt, type QueryProtocolMessage } from "./prompt.ts";
import { buildSessionMemoryUpdatePrompt } from "./sessionMemoryPrompt.ts";

function createTranscriptMessages(): QueryProtocolMessage[] {
  return [
    {
      role: "user",
      content: "Check the latest OpenAI docs for this SDK issue."
    }
  ];
}

test("buildQueryTurnPrompt teaches the model how to use web research tools", () => {
  const prompt = buildQueryTurnPrompt({
    workspaceRoot: "/tmp/workspace",
    accessPermission: "workspace_only",
    iterationNo: 1,
    session: {
      kind: "primary",
      title: "Web research prompt"
    },
    activeTask: null,
    transcriptMessages: createTranscriptMessages(),
    compaction: null,
    contextNotes: []
  });

  assert.match(prompt.systemPrompt, /# 联网研究策略/);
  assert.match(prompt.systemPrompt, /WebSearch 用于发现，WebFetch 用于核实/);
  assert.match(prompt.systemPrompt, /权威来源/);
  assert.match(prompt.systemPrompt, /具体来源页/);
});

test("buildQueryTurnPrompt includes browser automation guidance when browser tools are available", () => {
  const prompt = buildQueryTurnPrompt({
    workspaceRoot: "/tmp/workspace",
    accessPermission: "workspace_only",
    iterationNo: 1,
    session: {
      kind: "primary",
      title: "Browser automation prompt"
    },
    activeTask: null,
    transcriptMessages: createTranscriptMessages(),
    compaction: null,
    contextNotes: []
  });

  assert.match(prompt.systemPrompt, /# 浏览器自动化策略/);
  assert.match(prompt.systemPrompt, /先用 BrowserInspect 理解当前页面，再做 BrowserAction/);
});

test("delegated agent prompts preserve web sourcing guidance", () => {
  assert.match(
    getAgentDefinition("general-purpose").systemPrompt,
    /优先使用权威来源，并汇报你依赖的具体 URL/
  );
  assert.match(
    getAgentDefinition("explorer").systemPrompt,
    /优先官方文档，并给出重要结论背后的精确 URL/
  );
  assert.match(
    getAgentDefinition("worker").systemPrompt,
    /用 WebSearch\/WebFetch 进行核实，并注明使用过的具体来源/
  );
});

test("compaction and session memory prompts preserve material web sources", () => {
  const compactMessages = buildCompactSummaryPrompt({
    messages: createTranscriptMessages(),
    structuredSummary: {
      facts: [],
      completedActions: [],
      openQuestions: [],
      filesTouched: [],
      taskState: [],
      skillsUsed: [],
      skillConstraints: [],
      skillResourcesLoaded: []
    },
    existingCompaction: null
  });

  assert.match(
    compactMessages[0]?.role === "system" ? compactMessages[0].content : "",
    /保留具体查询词、URL、来源标题\/域名/
  );
  assert.match(
    compactMessages.at(-1)?.role === "user" ? compactMessages.at(-1)?.content ?? "" : "",
    /重要的 Web 来源/
  );

  const sessionMemoryMessages = buildSessionMemoryUpdatePrompt({
    session: {
      title: "Web memory",
      kind: "primary"
    },
    existingMemory: null,
    projectMemoryManifest: null,
    messages: createTranscriptMessages(),
    upToSequenceNo: 5
  });

  assert.match(
    sessionMemoryMessages[1]?.role === "user" ? sessionMemoryMessages[1].content : "",
    /精确的查询词、URL、页面标题或来源域名/
  );
});

test("memory extraction prompt allows durable external references", () => {
  const messages = buildMemoryExtractionPrompt({
    messages: createTranscriptMessages(),
    existingManifest: "",
    target: {
      scope: "project"
    }
  });

  assert.match(
    messages[0]?.role === "system" ? messages[0].content : "",
    /权威外部文档、规范或 URL/
  );
});
