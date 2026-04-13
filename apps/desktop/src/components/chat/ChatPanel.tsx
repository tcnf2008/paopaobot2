import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { toast } from "sonner";
import type {
  SessionContextUsageSnapshot,
  SessionSnapshot,
  TranscriptDisplayDiffHunk,
  TranscriptDisplayPayload,
  TranscriptFileChangeDisplay,
  TranscriptMessageSnapshot
} from "@paopao/shared";
import {
  selectDisabled,
  usePaopaoActions,
  usePaopaoSelector
} from "../../state/paopaoStore";
import { getDisplayedTurnMessage } from "./chatTurnPresentation";
import { MessageContent } from "./MessageContent";
import { MessageAttachments } from "./MessageAttachments";
import { Composer } from "./Composer";

const FileChangeDiff = lazy(() =>
  import("./FileChangeDiff").then((module) => ({
    default: module.FileChangeDiff
  }))
);

const AUTO_SCROLL_THRESHOLD_PX = 80;
const EXPLORATION_TOOL_NAMES = new Set([
  "Read",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "TaskRead",
  "MemoryRead",
  "MemorySearch"
]);

type RenderItem =
  | {
      type: "message";
      key: string;
      message: TranscriptMessageSnapshot;
    }
  | {
      type: "turn";
      key: string;
      turnId: string;
      userMessage: TranscriptMessageSnapshot;
      processMessages: TranscriptMessageSnapshot[];
      finalMessage: TranscriptMessageSnapshot | null;
      isRunning: boolean;
    };

type ProcessEntry =
  | {
      type: "thought";
      key: string;
      message: TranscriptMessageSnapshot;
      label: string | null;
      tone: "normal" | "note" | "error";
    }
  | {
      type: "file_change";
      key: string;
      change: TranscriptFileChangeDisplay;
      time: string;
    }
  | {
      type: "activity";
      key: string;
      title: string;
      detail: string | null;
      tone: "running" | "success" | "error" | "neutral";
      time: string;
    };

type ExplorationAggregate = {
  key: string;
  tone: "running" | "neutral";
  lastCreatedAt: string;
  filesRead: number;
  searches: number;
  searchHits: number;
  filesFound: number;
  webPages: number;
  memoriesRead: number;
  tasksChecked: number;
  hint: string | null;
};

type ActivityTone = Extract<ProcessEntry, { type: "activity" }>["tone"];

type SubagentCompletionSummary = {
  agentType: string;
  status: string;
  taskId: string;
  childSessionId: string;
  summary: string;
  changedFiles: string[];
  verification: string[];
  riskLevel: string | null;
};

type PreparedRenderItem =
  | Extract<RenderItem, { type: "message" }>
  | (Extract<RenderItem, { type: "turn" }> & {
      processEntries: ProcessEntry[];
    });

type RenderListItem =
  | {
      type: "render";
      key: string;
      item: PreparedRenderItem;
    }
  | {
      type: "streaming";
      key: string;
    };

const PanelLeftIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
    <line x1="9" y1="3" x2="9" y2="21" />
  </svg>
);

const ChevronIcon = ({ expanded }: { expanded: boolean }) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ transform: expanded ? "rotate(180deg)" : "rotate(0deg)", transition: "transform 0.2s ease" }}
  >
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

function formatMessageTime(value: string): string {
  return new Date(value).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit"
  });
}

function formatTokenCount(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString();
}

function formatUsagePercent(value: number): string {
  if (!Number.isFinite(value)) {
    return "0.0%";
  }

  return `${Math.max(0, value).toFixed(1)}%`;
}

function getContextUsageTone(
  usagePercent: number
): "low" | "medium" | "high" {
  if (usagePercent >= 90) {
    return "high";
  }

  if (usagePercent >= 70) {
    return "medium";
  }

  return "low";
}

function buildFallbackContextUsage(
  limitTokens: number,
  reservedOutputTokens: number
): SessionContextUsageSnapshot {
  return {
    usedTokens: 0,
    limitTokens,
    usagePercent: 0,
    reservedOutputTokens,
    effectiveWindowTokens: Math.max(1_024, limitTokens - reservedOutputTokens)
  };
}

function formatDuration(start: string, end: string): string {
  const durationMs = Math.max(0, new Date(end).getTime() - new Date(start).getTime());
  const totalSeconds = Math.round(durationMs / 1000);

  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function getToolName(message: TranscriptMessageSnapshot): string | null {
  return typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : null;
}

function getToolCallId(message: TranscriptMessageSnapshot): string | null {
  return typeof message.contentJson?.toolCallId === "string" ? message.contentJson.toolCallId : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function getRecordField(
  source: Record<string, unknown> | null | undefined,
  key: string
): Record<string, unknown> | null {
  const value = source?.[key];
  return isRecord(value) ? value : null;
}

function getStringField(source: Record<string, unknown> | null | undefined, key: string): string | null {
  return typeof source?.[key] === "string" ? source[key] as string : null;
}

function getStringArrayField(source: Record<string, unknown> | null | undefined, key: string): string[] {
  const value = source?.[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function getNumberField(source: Record<string, unknown> | null | undefined, key: string): number | null {
  return typeof source?.[key] === "number" ? source[key] as number : null;
}

function getSubagentCompletionSummary(
  message: TranscriptMessageSnapshot
): SubagentCompletionSummary | null {
  if (message.contentJson?.source !== "subagent_completion") {
    return null;
  }

  const contentJson = message.contentJson;
  const handoff = getRecordField(contentJson, "handoff");
  const summary = getStringField(contentJson, "summary") ?? getStringField(handoff, "summary");
  const agentType = getStringField(contentJson, "agentType") ?? getStringField(handoff, "agentType");
  const status = getStringField(contentJson, "status") ?? getStringField(handoff, "status");
  const taskId = getStringField(contentJson, "taskId") ?? getStringField(handoff, "taskId");
  const childSessionId =
    getStringField(contentJson, "childSessionId") ?? getStringField(handoff, "childSessionId");

  if (!summary || !agentType || !status || !taskId || !childSessionId) {
    return null;
  }

  return {
    agentType,
    status,
    taskId,
    childSessionId,
    summary,
    changedFiles: getStringArrayField(handoff, "changedFiles"),
    verification: getStringArrayField(handoff, "verification"),
    riskLevel: getStringField(handoff, "riskLevel")
  };
}

function isSubagentCompletionMessage(message: TranscriptMessageSnapshot): boolean {
  return Boolean(getSubagentCompletionSummary(message));
}

function getInputSummary(message: TranscriptMessageSnapshot | null | undefined): string | null {
  return typeof message?.contentJson?.inputSummary === "string" ? message.contentJson.inputSummary : null;
}

function isDiffLineType(value: unknown): value is "context" | "add" | "remove" {
  return value === "context" || value === "add" || value === "remove";
}

function isTranscriptDisplayDiffHunk(value: unknown): value is TranscriptDisplayDiffHunk {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.oldStart === "number" &&
    typeof value.oldLines === "number" &&
    typeof value.newStart === "number" &&
    typeof value.newLines === "number" &&
    typeof value.header === "string" &&
    Array.isArray(value.lines) &&
    value.lines.every(
      (line) =>
        isRecord(line) &&
        isDiffLineType(line.type) &&
        typeof line.text === "string" &&
        (typeof line.oldLineNumber === "number" || line.oldLineNumber === null) &&
        (typeof line.newLineNumber === "number" || line.newLineNumber === null)
    )
  );
}

function isTranscriptFileChangeDisplay(value: unknown): value is TranscriptFileChangeDisplay {
  if (!isRecord(value)) {
    return false;
  }

  return (
    value.kind === "file_change" &&
    (value.action === "created" || value.action === "edited") &&
    typeof value.path === "string" &&
    typeof value.displayPath === "string" &&
    typeof value.additions === "number" &&
    typeof value.deletions === "number" &&
    Array.isArray(value.hunks) &&
    value.hunks.every(isTranscriptDisplayDiffHunk)
  );
}

function getDisplayPayload(message: TranscriptMessageSnapshot): TranscriptDisplayPayload | null {
  const display = message.contentJson?.display;
  return isTranscriptFileChangeDisplay(display) ? display : null;
}

function shortPath(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) {
    return value;
  }
  return parts.slice(-3).join("/");
}

function compactText(value: string, maxLength = 100): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function normalizeProcessText(value: string): string {
  return value.trim();
}

function formatActivityLine(entry: Extract<ProcessEntry, { type: "activity" }>): string {
  return normalizeProcessText(entry.detail ? `${entry.title}：${entry.detail}` : entry.title);
}

function getToolTarget(
  toolUse: TranscriptMessageSnapshot | null,
  toolResult: TranscriptMessageSnapshot | null
): string | null {
  const llmContent = isRecord(toolResult?.contentJson?.llmContent)
    ? toolResult.contentJson.llmContent
    : null;
  const fileRecord = getRecordField(llmContent, "file");
  const filePath =
    getStringField(fileRecord, "file_path") ??
    getStringField(llmContent, "file_path");

  if (filePath) {
    return shortPath(filePath);
  }

  const inputSummary = getInputSummary(toolUse);
  return inputSummary ? compactText(inputSummary, 70) : null;
}

function getThoughtLabel(message: TranscriptMessageSnapshot): string | null {
  if (message.kind === "summary") {
    return "上下文已压缩";
  }

  if (message.kind === "status") {
    return "等待输入";
  }

  if (message.kind === "error") {
    return "执行异常";
  }

  return null;
}

function getThoughtTone(message: TranscriptMessageSnapshot): "normal" | "note" | "error" {
  if (message.kind === "error") {
    return "error";
  }

  if (message.kind === "summary" || message.role === "system") {
    return "note";
  }

  return "normal";
}

function createActivityEntry(
  key: string,
  title: string,
  detail: string | null,
  tone: ActivityTone,
  createdAt: string
): ProcessEntry {
  return {
    type: "activity",
    key,
    title,
    detail,
    tone,
    time: formatMessageTime(createdAt)
  };
}

function createThoughtEntry(message: TranscriptMessageSnapshot): ProcessEntry {
  return {
    type: "thought",
    key: message.id,
    message,
    label: getThoughtLabel(message),
    tone: getThoughtTone(message)
  };
}

function createFileChangeEntry(
  key: string,
  change: TranscriptFileChangeDisplay,
  createdAt: string
): ProcessEntry {
  return {
    type: "file_change",
    key,
    change,
    time: formatMessageTime(createdAt)
  };
}

function isThoughtProcessMessage(message: TranscriptMessageSnapshot): boolean {
  if (message.role === "assistant" && ["text", "status", "error"].includes(message.kind)) {
    return true;
  }

  return message.kind === "summary" || message.role === "system";
}

function buildPendingToolEntry(toolUse: TranscriptMessageSnapshot): ProcessEntry {
  const toolName = getToolName(toolUse);
  const target = getToolTarget(toolUse, null);
  const inputSummary = getInputSummary(toolUse);

  if (toolName === "Edit") {
    return createActivityEntry(
      toolUse.id,
      target ? `正在修改 ${target}` : "正在修改文件",
      null,
      "running",
      toolUse.createdAt
    );
  }

  if (toolName === "Write") {
    return createActivityEntry(
      toolUse.id,
      target ? `正在写入 ${target}` : "正在写入文件",
      null,
      "running",
      toolUse.createdAt
    );
  }

  if (toolName === "Bash") {
    return createActivityEntry(
      toolUse.id,
      "正在执行命令",
      inputSummary ? compactText(inputSummary, 90) : null,
      "running",
      toolUse.createdAt
    );
  }

  if (toolName === "Subagent") {
    return createActivityEntry(
      toolUse.id,
      "正在委派子任务",
      inputSummary ? compactText(inputSummary, 90) : null,
      "running",
      toolUse.createdAt
    );
  }

  if (toolName === "MemoryWrite") {
    return createActivityEntry(toolUse.id, "正在写入记忆", null, "running", toolUse.createdAt);
  }

  if (toolName === "MemoryConsolidate") {
    return createActivityEntry(toolUse.id, "正在整理记忆", null, "running", toolUse.createdAt);
  }

  if (toolName === "TaskCancel") {
    return createActivityEntry(toolUse.id, "正在取消任务", null, "running", toolUse.createdAt);
  }

  return createActivityEntry(
    toolUse.id,
    toolName ? `正在执行 ${toolName}` : "正在执行操作",
    inputSummary ? compactText(inputSummary, 90) : null,
    "running",
    toolUse.createdAt
  );
}

function buildToolResultEntry(
  toolUse: TranscriptMessageSnapshot | null,
  toolResult: TranscriptMessageSnapshot
): ProcessEntry {
  const display = getDisplayPayload(toolResult);
  if (display?.kind === "file_change") {
    return createFileChangeEntry(toolResult.id, display, toolResult.createdAt);
  }

  const toolName = getToolName(toolResult) ?? getToolName(toolUse ?? toolResult);
  const llmContent = isRecord(toolResult.contentJson?.llmContent)
    ? toolResult.contentJson.llmContent
    : null;
  const target = getToolTarget(toolUse, toolResult);
  const isError = toolResult.kind === "error";
  const failureDetail = compactText(toolResult.contentText, 110);

  if (toolName === "Edit") {
    const matchCount = getNumberField(llmContent, "match_count");
    return createActivityEntry(
      toolResult.id,
      target ? `${isError ? "修改失败" : "已修改"} ${target}` : isError ? "修改失败" : "已修改文件",
      isError ? failureDetail : matchCount ? `更新 ${matchCount} 处内容` : null,
      isError ? "error" : "success",
      toolResult.createdAt
    );
  }

  if (toolName === "Write") {
    const bytesWritten = getNumberField(llmContent, "bytes_written");
    return createActivityEntry(
      toolResult.id,
      target ? `${isError ? "写入失败" : "已写入"} ${target}` : isError ? "写入失败" : "已写入文件",
      isError ? failureDetail : bytesWritten ? `${bytesWritten} bytes` : null,
      isError ? "error" : "success",
      toolResult.createdAt
    );
  }

  if (toolName === "Bash") {
    const detail = getInputSummary(toolUse);
    return createActivityEntry(
      toolResult.id,
      isError ? "命令执行失败" : "已执行命令",
      isError ? failureDetail : detail ? compactText(detail, 90) : null,
      isError ? "error" : "neutral",
      toolResult.createdAt
    );
  }

  if (toolName === "Subagent") {
    const detail = getInputSummary(toolUse);
    return createActivityEntry(
      toolResult.id,
      isError ? "子任务委派失败" : "已委派子任务",
      isError ? failureDetail : detail ? compactText(detail, 90) : null,
      isError ? "error" : "neutral",
      toolResult.createdAt
    );
  }

  if (toolName === "MemoryWrite") {
    return createActivityEntry(
      toolResult.id,
      isError ? "记忆写入失败" : "已写入记忆",
      isError ? failureDetail : compactText(toolResult.contentText, 90),
      isError ? "error" : "success",
      toolResult.createdAt
    );
  }

  if (toolName === "MemoryConsolidate") {
    return createActivityEntry(
      toolResult.id,
      isError ? "记忆整理失败" : "已整理记忆",
      compactText(toolResult.contentText, 90),
      isError ? "error" : "neutral",
      toolResult.createdAt
    );
  }

  if (toolName === "TaskCancel") {
    return createActivityEntry(
      toolResult.id,
      isError ? "任务取消失败" : "已取消任务",
      compactText(toolResult.contentText, 90),
      isError ? "error" : "neutral",
      toolResult.createdAt
    );
  }

  return createActivityEntry(
    toolResult.id,
    toolName ? `${isError ? "执行失败" : "已完成"} ${toolName}` : isError ? "执行失败" : "已完成操作",
    compactText(isError ? toolResult.contentText : getInputSummary(toolUse) ?? toolResult.contentText, 90),
    isError ? "error" : "neutral",
    toolResult.createdAt
  );
}

function buildExplorationAggregate(
  toolUse: TranscriptMessageSnapshot | null,
  message: TranscriptMessageSnapshot
): ExplorationAggregate | null {
  const toolName = getToolName(message) ?? getToolName(toolUse ?? message);
  if (!toolName || !EXPLORATION_TOOL_NAMES.has(toolName)) {
    return null;
  }

  const llmContent = isRecord(message.contentJson?.llmContent) ? message.contentJson.llmContent : null;
  const aggregate: ExplorationAggregate = {
    key: message.id,
    tone: message.kind === "tool_use" ? "running" : "neutral",
    lastCreatedAt: message.createdAt,
    filesRead: 0,
    searches: 0,
    searchHits: 0,
    filesFound: 0,
    webPages: 0,
    memoriesRead: 0,
    tasksChecked: 0,
    hint: getInputSummary(toolUse ?? message)
  };

  if (toolName === "Read") {
    aggregate.filesRead = 1;
    return aggregate;
  }

  if (toolName === "Grep") {
    aggregate.searches = 1;
    aggregate.searchHits = getNumberField(llmContent, "num_files") ?? 0;
    return aggregate;
  }

  if (toolName === "Glob") {
    aggregate.filesFound = getNumberField(llmContent, "count") ?? 0;
    return aggregate;
  }

  if (toolName === "WebSearch" || toolName === "MemorySearch") {
    aggregate.searches = 1;
    return aggregate;
  }

  if (toolName === "WebFetch") {
    aggregate.webPages = 1;
    return aggregate;
  }

  if (toolName === "MemoryRead") {
    aggregate.memoriesRead = 1;
    return aggregate;
  }

  if (toolName === "TaskRead") {
    aggregate.tasksChecked = 1;
    return aggregate;
  }

  return aggregate;
}

function appendExplorationAggregate(
  current: ExplorationAggregate | null,
  next: ExplorationAggregate
): ExplorationAggregate {
  if (!current) {
    return next;
  }

  return {
    key: current.key,
    tone: current.tone === "running" || next.tone === "running" ? "running" : "neutral",
    lastCreatedAt: next.lastCreatedAt,
    filesRead: current.filesRead + next.filesRead,
    searches: current.searches + next.searches,
    searchHits: current.searchHits + next.searchHits,
    filesFound: current.filesFound + next.filesFound,
    webPages: current.webPages + next.webPages,
    memoriesRead: current.memoriesRead + next.memoriesRead,
    tasksChecked: current.tasksChecked + next.tasksChecked,
    hint: current.hint ?? next.hint
  };
}

function buildExplorationEntry(aggregate: ExplorationAggregate): ProcessEntry {
  const parts: string[] = [];

  if (aggregate.filesRead > 0) {
    parts.push(`读取 ${aggregate.filesRead} 个文件`);
  }
  if (aggregate.searches > 0) {
    parts.push(`搜索 ${aggregate.searches} 次`);
  }
  if (aggregate.searchHits > 0) {
    parts.push(`命中 ${aggregate.searchHits} 个文件`);
  }
  if (aggregate.filesFound > 0) {
    parts.push(`发现 ${aggregate.filesFound} 个文件`);
  }
  if (aggregate.webPages > 0) {
    parts.push(`查看 ${aggregate.webPages} 个网页`);
  }
  if (aggregate.memoriesRead > 0) {
    parts.push(`读取 ${aggregate.memoriesRead} 条记忆`);
  }
  if (aggregate.tasksChecked > 0) {
    parts.push(`检查 ${aggregate.tasksChecked} 个任务`);
  }

  return createActivityEntry(
    aggregate.key,
    aggregate.tone === "running" ? "正在探索" : "已完成探索",
    parts.join("，") || aggregate.hint,
    aggregate.tone,
    aggregate.lastCreatedAt
  );
}

function buildProcessEntries(processMessages: TranscriptMessageSnapshot[]): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  const pendingToolUses = new Map<string, TranscriptMessageSnapshot>();
  const pendingToolUseOrder: TranscriptMessageSnapshot[] = [];
  let explorationAggregate: ExplorationAggregate | null = null;

  const flushExplorationAggregate = () => {
    if (!explorationAggregate) {
      return;
    }
    entries.push(buildExplorationEntry(explorationAggregate));
    explorationAggregate = null;
  };

  for (const message of processMessages) {
    if (isThoughtProcessMessage(message)) {
      flushExplorationAggregate();
      entries.push(createThoughtEntry(message));
      continue;
    }

    if (message.kind === "tool_use") {
      const toolCallId = getToolCallId(message);
      if (toolCallId) {
        pendingToolUses.set(toolCallId, message);
        pendingToolUseOrder.push(message);
      } else {
        flushExplorationAggregate();
        entries.push(buildPendingToolEntry(message));
      }
      continue;
    }

    if (message.role === "tool" && (message.kind === "tool_result" || message.kind === "error")) {
      const toolCallId = getToolCallId(message);
      const matchingToolUse = toolCallId ? pendingToolUses.get(toolCallId) ?? null : null;
      if (toolCallId) {
        pendingToolUses.delete(toolCallId);
      }

      if (message.kind !== "error") {
        const explorationEvent = buildExplorationAggregate(matchingToolUse, message);
        if (explorationEvent) {
          explorationAggregate = appendExplorationAggregate(explorationAggregate, explorationEvent);
          continue;
        }
      }

      flushExplorationAggregate();
      entries.push(buildToolResultEntry(matchingToolUse, message));
      continue;
    }

    flushExplorationAggregate();
    entries.push(createThoughtEntry(message));
  }

  for (const toolUse of pendingToolUseOrder) {
    const toolCallId = getToolCallId(toolUse);
    if (toolCallId && !pendingToolUses.has(toolCallId)) {
      continue;
    }

    const explorationEvent = buildExplorationAggregate(toolUse, toolUse);
    if (explorationEvent) {
      explorationAggregate = appendExplorationAggregate(explorationAggregate, explorationEvent);
      continue;
    }

    flushExplorationAggregate();
    entries.push(buildPendingToolEntry(toolUse));
  }

  flushExplorationAggregate();
  return entries;
}

function buildRenderItems(
  messages: TranscriptMessageSnapshot[],
  sessionStatus: SessionSnapshot["status"] | null | undefined
): RenderItem[] {
  const items: RenderItem[] = [];
  let pendingTurn:
    | {
        turnId: string;
        userMessage: TranscriptMessageSnapshot;
        processMessages: TranscriptMessageSnapshot[];
        finalMessage: TranscriptMessageSnapshot | null;
      }
    | null = null;

  const flushPendingTurn = () => {
    if (!pendingTurn) {
      return;
    }

    const isRunning =
      ["resuming", "querying_model", "executing_tool", "compacting", "retrying"].includes(
        sessionStatus ?? ""
      ) &&
      pendingTurn.finalMessage === null &&
      pendingTurn.userMessage.id === messages.filter((message) => message.role === "user").at(-1)?.id;

    items.push({
      type: "message",
      key: pendingTurn.userMessage.id,
      message: pendingTurn.userMessage
    });

    if (pendingTurn.processMessages.length > 0 || pendingTurn.finalMessage) {
      items.push({
        type: "turn",
        key: `turn-${pendingTurn.turnId}`,
        turnId: pendingTurn.turnId,
        userMessage: pendingTurn.userMessage,
        processMessages: pendingTurn.processMessages,
        finalMessage: pendingTurn.finalMessage,
        isRunning
      });
    }

    pendingTurn = null;
  };

  for (const message of messages) {
    if (isSubagentCompletionMessage(message)) {
      flushPendingTurn();
      items.push({
        type: "message",
        key: message.id,
        message
      });
      continue;
    }

    if (message.role === "user" && message.kind === "text") {
      flushPendingTurn();
      pendingTurn = {
        turnId: message.id,
        userMessage: message,
        processMessages: [],
        finalMessage: null
      };
      continue;
    }

    if (!pendingTurn) {
      items.push({
        type: "message",
        key: message.id,
        message
      });
      continue;
    }

    const isFinalAssistantMessage =
      message.role === "assistant" &&
      (message.kind === "text" || message.kind === "status" || message.kind === "error");

    if (isFinalAssistantMessage) {
      if (pendingTurn.finalMessage) {
        pendingTurn.processMessages.push(pendingTurn.finalMessage);
      }
      pendingTurn.finalMessage = message;
      continue;
    }

    pendingTurn.processMessages.push(message);
  }

  flushPendingTurn();
  return items;
}

const MessageCard = React.memo(function MessageCard({
  message,
  onOpenAttachment,
  onSaveAttachment,
  options
}: {
  message: TranscriptMessageSnapshot;
  onOpenAttachment?: (assetId: string) => void;
  onSaveAttachment?: (assetId: string) => void;
  options?: {
    className?: string;
  };
}) {
  const handleCopy = React.useCallback(() => {
    navigator.clipboard.writeText(message.contentText)
      .then(() => toast.success("已复制到剪贴板"))
      .catch(() => toast.error("复制失败"));
  }, [message.contentText]);
  const subagentCompletion = getSubagentCompletionSummary(message);

  return (
    <div className={`message-wrapper message-wrapper-${message.role}`}>
      <article
        className={`message-card message-${message.role}${subagentCompletion ? " message-subagent-completion" : ""}${options?.className ? ` ${options.className}` : ""}`}
      >
        {subagentCompletion ? (
          <div className="subagent-completion-card">
            <div className="subagent-completion-header">
              <div>
                <div className="section-label">Background Subagent</div>
                <h3>{subagentCompletion.agentType}</h3>
              </div>
              <span className={`badge badge-${
                subagentCompletion.status === "failed"
                  ? "failed"
                  : subagentCompletion.status === "cancelled"
                    ? "cancelled"
                    : "succeeded"
              }`}>
                {subagentCompletion.status}
              </span>
            </div>
            <p>{subagentCompletion.summary}</p>
            <div className="subagent-completion-meta">
              <span>task: {subagentCompletion.taskId}</span>
              <span>session: {subagentCompletion.childSessionId}</span>
              {subagentCompletion.riskLevel ? <span>risk: {subagentCompletion.riskLevel}</span> : null}
            </div>
            {subagentCompletion.changedFiles.length > 0 ? (
              <div className="subagent-completion-section">
                <span className="section-label">Changed Files</span>
                <ul>
                  {subagentCompletion.changedFiles.map((filePath) => (
                    <li key={filePath}>{filePath}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {subagentCompletion.verification.length > 0 ? (
              <div className="subagent-completion-section">
                <span className="section-label">Verification</span>
                <ul>
                  {subagentCompletion.verification.map((command) => (
                    <li key={command}>{command}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : (
          <MessageContent content={message.contentText} />
        )}
        {message.attachments && message.attachments.length > 0 && onOpenAttachment && onSaveAttachment ? (
          <MessageAttachments
            attachments={message.attachments}
            onOpen={onOpenAttachment}
            onSave={onSaveAttachment}
          />
        ) : null}
      </article>
      <div className="message-actions">
        <span>{formatMessageTime(message.createdAt)}</span>
        <button type="button" className="message-copy-button" onClick={handleCopy} title="复制消息">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
          </svg>
          复制
        </button>
      </div>
    </div>
  );
});

function formatFileChangeSummary(change: TranscriptFileChangeDisplay): string {
  const verb = change.action === "created" ? "Created" : "Edited";
  return `${verb} ${change.displayPath}`;
}

export function ChatPanel({ onToggleSidebar }: { onToggleSidebar?: () => void }) {
  const session = usePaopaoSelector((state) => state.session);
  const appSettings = usePaopaoSelector((state) => state.appSettings);
  const workspaceId = usePaopaoSelector((state) => state.workspace?.id ?? null);
  const skillLibrary = usePaopaoSelector((state) => state.skillLibrary);
  const messages = usePaopaoSelector((state) => state.messages);
  const streamingText = usePaopaoSelector((state) => state.streamingText);
  const streamingToolName = usePaopaoSelector((state) => state.streamingToolName);
  const streamingToolArguments = usePaopaoSelector((state) => state.streamingToolArguments);
  const isStreaming = usePaopaoSelector((state) => state.isStreaming);
  const disabled = usePaopaoSelector(selectDisabled);
  const actions = usePaopaoActions();
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const previousRunningTurnsRef = useRef<Record<string, boolean>>({});
  const [expandedTurns, setExpandedTurns] = useState<Record<string, boolean>>({});
  const [expandedFileChanges, setExpandedFileChanges] = useState<Record<string, boolean>>({});
  const [isPinnedToBottom, setIsPinnedToBottom] = useState(true);
  const [hasUnseenUpdates, setHasUnseenUpdates] = useState(false);
  const [copiedSessionId, setCopiedSessionId] = useState<string | null>(null);
  const activeSkillDetails = useMemo(
    () =>
      skillLibrary.activeSkills.map((activeSkill) => ({
        activeSkill,
        snapshot: skillLibrary.skills.find((skill) => skill.id === activeSkill.skillId) ?? null
      })),
    [skillLibrary]
  );
  const renderItems = useMemo<PreparedRenderItem[]>(() => {
    return buildRenderItems(messages, session?.status).map((item) =>
      item.type === "turn"
        ? {
            ...item,
            processEntries: buildProcessEntries(item.processMessages)
          }
        : item
    );
  }, [messages, session?.status]);
  const contextUsage = useMemo(() => {
    if (session?.contextUsage) {
      return session.contextUsage;
    }

    if (!session) {
      return null;
    }

    if (session.messageCount === 0) {
      return buildFallbackContextUsage(
        appSettings.llmContextWindowTokens,
        appSettings.llmMaxOutputTokens
      );
    }

    return null;
  }, [appSettings.llmContextWindowTokens, appSettings.llmMaxOutputTokens, session]);
  const hasLiveStreamingContent = Boolean(
    isStreaming || streamingText || streamingToolName || streamingToolArguments
  );
  const canCancelSession = Boolean(
    session &&
      ["resuming", "querying_model", "executing_tool", "compacting", "retrying"].includes(session.status)
  );
  const renderListItems = useMemo<RenderListItem[]>(
    () => [
      ...renderItems.map((item) => ({
        type: "render" as const,
        key: item.key,
        item
      })),
      ...(hasLiveStreamingContent
        ? [
            {
              type: "streaming" as const,
              key: "streaming-preview"
            }
          ]
        : [])
    ],
    [hasLiveStreamingContent, renderItems]
  );
  const rowVirtualizer = useVirtualizer({
    count: renderListItems.length,
    getScrollElement: () => messageListRef.current,
    getItemKey: (index) => renderListItems[index]?.key ?? index,
    estimateSize: (index) => {
      const row = renderListItems[index];
      if (!row) {
        return 120;
      }
      return row.type === "streaming" ? 180 : row.item.type === "turn" ? 260 : 132;
    },
    overscan: 6
  });

  function scrollToLatest(behavior: ScrollBehavior = "auto"): void {
    if (renderListItems.length === 0) {
      return;
    }

    rowVirtualizer.scrollToIndex(renderListItems.length - 1, {
      align: "end",
      behavior
    });
  }

  function syncPinnedState(nextValue: boolean): void {
    pinnedToBottomRef.current = nextValue;
    setIsPinnedToBottom((current) => (current === nextValue ? current : nextValue));
    if (nextValue) {
      setHasUnseenUpdates(false);
    }
  }

  useEffect(() => {
    const element = messageListRef.current;
    if (!element) {
      return;
    }

    previousRunningTurnsRef.current = {};
    pinnedToBottomRef.current = true;
    setExpandedTurns({});
    setExpandedFileChanges({});
    setIsPinnedToBottom(true);
    setHasUnseenUpdates(false);
    setCopiedSessionId(null);
    requestAnimationFrame(() => {
      scrollToLatest();
    });
  }, [session?.id]);

  useEffect(() => {
    const runningTurns = Object.fromEntries(
      renderItems
        .filter((item): item is Extract<PreparedRenderItem, { type: "turn" }> => item.type === "turn")
        .map((item) => [item.turnId, item.isRunning])
    );
    const previousRunningTurns = previousRunningTurnsRef.current;

    setExpandedTurns((current) => {
      const next: Record<string, boolean> = {};
      let changed = false;

      for (const item of renderItems) {
        if (item.type !== "turn") {
          continue;
        }

        const wasRunning = previousRunningTurns[item.turnId] ?? false;
        let nextValue = current[item.turnId] ?? false;

        if (item.isRunning) {
          nextValue = true;
        } else if (wasRunning) {
          nextValue = false;
        }

        next[item.turnId] = nextValue;

        if (current[item.turnId] !== nextValue) {
          changed = true;
        }
      }

      if (Object.keys(current).length !== Object.keys(next).length) {
        changed = true;
      }

      return changed ? next : current;
    });

    previousRunningTurnsRef.current = runningTurns;
  }, [renderItems]);

  useEffect(() => {
    if (pinnedToBottomRef.current) {
      requestAnimationFrame(() => {
        scrollToLatest();
      });
      setHasUnseenUpdates(false);
      return;
    }

    if (messages.length > 0 || hasLiveStreamingContent) {
      setHasUnseenUpdates(true);
    }
  }, [
    messages,
    streamingText,
    streamingToolName,
    streamingToolArguments,
    isStreaming,
    hasLiveStreamingContent
  ]);

  useEffect(() => {
    if (!pinnedToBottomRef.current) {
      return;
    }

    requestAnimationFrame(() => {
      scrollToLatest();
    });
  }, [expandedTurns]);

  function handleMessageListScroll(): void {
    const element = messageListRef.current;
    if (!element) {
      return;
    }

    const distanceToBottom = element.scrollHeight - element.clientHeight - element.scrollTop;
    syncPinnedState(distanceToBottom <= AUTO_SCROLL_THRESHOLD_PX);
  }

  function toggleTurn(turnId: string): void {
    setExpandedTurns((current) => ({
      ...current,
      [turnId]: !current[turnId]
    }));
  }

  function toggleFileChange(key: string): void {
    setExpandedFileChanges((current) => ({
      ...current,
      [key]: !current[key]
    }));
  }

  async function handleCopySessionId(): Promise<void> {
    if (!session?.id) {
      return;
    }

    try {
      await navigator.clipboard.writeText(session.id);
      setCopiedSessionId(session.id);
      window.setTimeout(() => {
        setCopiedSessionId((current) => (current === session.id ? null : current));
      }, 1_500);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "复制 session id 失败。");
    }
  }

  function renderListItemContent(listItem: RenderListItem): React.ReactNode {
    if (listItem.type === "streaming") {
      return (
        <section className="message-turn">
          <div className="execution-shell">
            <div className="execution-divider">
              <span>处理中</span>
            </div>

            <div className="execution-steps">
              {streamingToolName || streamingToolArguments ? (
                <article className="execution-process-line execution-process-line-activity execution-process-line-running">
                  <div className="execution-process-text">
                    {normalizeProcessText(
                      streamingToolArguments
                        ? `${streamingToolName ? `正在准备 ${streamingToolName}` : "正在准备工具调用"}：${compactText(streamingToolArguments, 120)}`
                        : streamingToolName
                          ? `正在准备 ${streamingToolName}`
                          : "正在准备工具调用"
                    )}
                  </div>
                </article>
              ) : null}
            </div>
          </div>

          {streamingText ? (
            <article className="execution-process-line execution-process-line-thought execution-process-line-normal">
              <div className="execution-process-text">{normalizeProcessText(streamingText)}</div>
            </article>
          ) : null}
        </section>
      );
    }

    const item = listItem.item;
    if (item.type === "message") {
      return (
        <MessageCard
          message={item.message}
          onOpenAttachment={(assetId) => {
            if (!workspaceId || !session) {
              return;
            }
            void actions.openAttachment({
              workspaceId,
              sessionId: session.id,
              assetId
            });
          }}
          onSaveAttachment={(assetId) => {
            if (!workspaceId || !session) {
              return;
            }
            void actions.saveAttachment({
              workspaceId,
              sessionId: session.id,
              assetId
            });
          }}
        />
      );
    }

    const isExpanded = expandedTurns[item.turnId] ?? item.isRunning;
    const displayedFinalMessage = item.finalMessage
      ? getDisplayedTurnMessage({
          finalMessage: item.finalMessage,
          processMessages: item.processMessages,
          userMessage: item.userMessage
        })
      : null;
    const lastVisibleMessage =
      displayedFinalMessage ?? item.processMessages[item.processMessages.length - 1] ?? item.userMessage;
    const executionLabel = item.isRunning
      ? `处理中 · ${formatDuration(item.userMessage.createdAt, new Date().toISOString())}`
      : `处理完成 · ${formatDuration(item.userMessage.createdAt, lastVisibleMessage.createdAt)}`;

    return (
      <section className="message-turn">
        {item.processMessages.length > 0 ? (
          <div className="execution-shell">
            <div className="execution-divider">
              <span>{executionLabel}</span>
            </div>

            <button
              type="button"
              className="execution-toggle"
              onClick={() => toggleTurn(item.turnId)}
              aria-expanded={isExpanded}
            >
              <span className="execution-toggle-label">
                <span>处理过程</span>
                <span className="execution-toggle-count">
                  {item.processEntries.length} 条
                  {item.isRunning ? " · 持续更新" : ""}
                </span>
              </span>
              <span className="execution-toggle-action">
                {isExpanded ? "收起" : "展开"}
                <ChevronIcon expanded={isExpanded} />
              </span>
            </button>

            {isExpanded ? (
              <div className="execution-steps">
                {item.processEntries.map((entry) => {
                  if (entry.type === "thought") {
                    return (
                      <article
                        key={entry.key}
                        className={`execution-process-line execution-process-line-thought execution-process-line-${entry.tone}`}
                      >
                        <div className="execution-process-text">
                          {normalizeProcessText(entry.message.contentText)}
                        </div>
                      </article>
                    );
                  }

                  if (entry.type === "file_change") {
                    const isExpandedFileChange = expandedFileChanges[entry.key] ?? false;

                    return (
                      <article
                        key={entry.key}
                        className={`execution-file-change${
                          isExpandedFileChange ? " execution-file-change-expanded" : ""
                        }`}
                      >
                        <button
                          type="button"
                          className="execution-file-change-toggle"
                          onClick={() => toggleFileChange(entry.key)}
                          aria-expanded={isExpandedFileChange}
                        >
                          <span className="execution-file-change-summary">
                            <span className="execution-file-change-title">
                              {formatFileChangeSummary(entry.change)}
                            </span>
                            <span className="execution-file-change-stats">
                              <span className="diff-added">+{entry.change.additions}</span>
                              <span className="diff-removed">-{entry.change.deletions}</span>
                            </span>
                          </span>
                          <span className="execution-toggle-action">
                            <span>{entry.time}</span>
                            <ChevronIcon expanded={isExpandedFileChange} />
                          </span>
                        </button>

                        {isExpandedFileChange ? (
                          <Suspense
                            fallback={
                              <div className="diff-loading">
                                正在加载 diff 详情...
                              </div>
                            }
                          >
                            <FileChangeDiff change={entry.change} />
                          </Suspense>
                        ) : null}
                      </article>
                    );
                  }

                  return (
                    <article
                      key={entry.key}
                      className={`execution-process-line execution-process-line-activity execution-process-line-${entry.tone}`}
                    >
                      <div className="execution-process-text">{formatActivityLine(entry)}</div>
                    </article>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {displayedFinalMessage ? (
          <MessageCard
            message={displayedFinalMessage}
            onOpenAttachment={(assetId) => {
              if (!workspaceId || !session) {
                return;
              }
              void actions.openAttachment({
                workspaceId,
                sessionId: session.id,
                assetId
              });
            }}
            onSaveAttachment={(assetId) => {
              if (!workspaceId || !session) {
                return;
              }
              void actions.saveAttachment({
                workspaceId,
                sessionId: session.id,
                assetId
              });
            }}
            options={{
              className: "message-final"
            }}
          />
        ) : null}
      </section>
    );
  }

  return (
    <section className="panel panel-chat">
      <div className="panel-header">
        <div className="chat-panel-header-row">
          <div className="chat-panel-header-main">
            {onToggleSidebar ? (
              <button
                onClick={onToggleSidebar}
                className="icon-button"
                title="Toggle Sidebar (Cmd+B)"
              >
                <PanelLeftIcon />
              </button>
            ) : null}
            <div className="chat-panel-title-block">
              <div className="section-label">Session</div>
              <h2>{session?.title ?? "Conversation"}</h2>
              {session?.id ? (
                <div className="session-id-row">
                  <button
                    type="button"
                    className="session-id-button"
                    onClick={() => void handleCopySessionId()}
                    title="复制 Session ID"
                  >
                    <span className="session-id-label">ID</span>
                    <span className="session-id-value">{session.id}</span>
                  </button>
                  <span className={`session-id-feedback ${copiedSessionId === session.id ? "visible" : ""}`}>
                    已复制
                  </span>
                </div>
              ) : null}
            </div>
          </div>
            <div className="chat-panel-header-meta">
              <div className="section-label">{session?.status ?? "idle"}</div>
            {contextUsage ? (
              <div
                className={`context-usage-pill context-usage-${getContextUsageTone(
                  contextUsage.usagePercent
                )}`}
                title={[
                  `上下文已用 ${formatTokenCount(contextUsage.usedTokens)} / ${formatTokenCount(
                    contextUsage.limitTokens
                  )} tokens`,
                  `占用率 ${formatUsagePercent(contextUsage.usagePercent)}`,
                  `安全输入预算 ${formatTokenCount(contextUsage.effectiveWindowTokens)} tokens`,
                  `预留输出 ${formatTokenCount(contextUsage.reservedOutputTokens)} tokens`
                ].join("\n")}
              >
                <span className="context-usage-pill-label">CTX</span>
                <span className="context-usage-pill-value">
                  {formatUsagePercent(contextUsage.usagePercent)}
                </span>
                <span className="context-usage-pill-track" aria-hidden="true">
                  <span
                    style={{
                      width: `${Math.max(0, Math.min(100, contextUsage.usagePercent))}%`
                    }}
                  />
                </span>
              </div>
            ) : null}
          </div>
        </div>
        {activeSkillDetails.length > 0 ? (
          <div className="active-skills-row">
            <div className="section-label">Active Skills</div>
            <div className="active-skills-list">
              {activeSkillDetails.map(({ activeSkill, snapshot }) => (
                <div key={activeSkill.skillId} className="active-skill-chip">
                  <div className="active-skill-chip-main">
                    <span className="active-skill-chip-title">{snapshot?.title ?? activeSkill.skillId}</span>
                    <span className="active-skill-chip-meta">
                      {activeSkill.triggerMode} · {activeSkill.loadLevel}
                    </span>
                  </div>
                  {workspaceId && session ? (
                    <div className="active-skill-feedback">
                      <button
                        type="button"
                        className="icon-button mini-action"
                        title="Skill helpful"
                        onClick={() => {
                          void actions
                            .submitSkillFeedback({
                              workspaceId,
                              sessionId: session.id,
                              skillId: activeSkill.skillId,
                              rating: "helpful"
                            })
                            .then(() => toast.success("已记录 helpful skill 反馈。"))
                            .catch(() => {});
                        }}
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M7 10v12" />
                          <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.98 2.26l-1.17 8A2 2 0 0 1 18.66 22H4a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2h3l3.43-6.87A2 2 0 0 1 12.22 0c.64 0 1.18.48 1.25 1.11z" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="icon-button mini-action"
                        title="Skill unhelpful"
                        onClick={() => {
                          void actions
                            .submitSkillFeedback({
                              workspaceId,
                              sessionId: session.id,
                              skillId: activeSkill.skillId,
                              rating: "unhelpful"
                            })
                            .then(() => toast.success("已记录 unhelpful skill 反馈。"))
                            .catch(() => {});
                        }}
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M17 14V2" />
                          <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.98-2.26l1.17-8A2 2 0 0 1 5.34 2H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-3l-3.43 6.87A2 2 0 0 1 11.78 24c-.64 0-1.18-.48-1.25-1.11z" />
                        </svg>
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div ref={messageListRef} className="message-list" onScroll={handleMessageListScroll}>
        {renderListItems.length === 0 ? (
          <div className="empty-state premium-empty">
            <div className="sparkle-icon">✨</div>
            <h3>欢迎使用 泡泡Bot</h3>
            <p>打开一个工作区，开启 AI 协作之旅。您可以试试：</p>
            <div className="empty-suggestions">
              <code>Read README.md</code>
              <code>Grep TODO --path src</code>
              <code>Bash pwd</code>
            </div>
          </div>
        ) : (
          <div
            className="message-list-virtual"
            style={{
              height: `${rowVirtualizer.getTotalSize()}px`,
              position: "relative",
              width: "100%"
            }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualItem) => {
              const listItem = renderListItems[virtualItem.index];
              if (!listItem) {
                return null;
              }

              return (
                <div
                  key={listItem.key}
                  data-index={virtualItem.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${virtualItem.start}px)`
                  }}
                >
                  {renderListItemContent(listItem)}
                </div>
              );
            })}
          </div>
        )}

        {!isPinnedToBottom && hasUnseenUpdates ? (
          <button
            type="button"
            className="jump-to-latest"
            onClick={() => {
              syncPinnedState(true);
              scrollToLatest("smooth");
            }}
          >
            回到最新
          </button>
        ) : null}
      </div>

      <Composer
        sessionId={session?.id ?? null}
        disabled={disabled}
        canCancel={canCancelSession}
        onSend={actions.sendMessage}
        onCancel={
          canCancelSession && workspaceId && session
            ? () => actions.cancelSession(workspaceId, session.id)
            : undefined
        }
      />
    </section>
  );
}
