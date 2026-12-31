import { TaskPlanCard } from "./TaskPlanCard";
import React, { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { toast } from "sonner";
import {
  getTranscriptMessageMetadata,
  getTranscriptMessageText,
  getTranscriptToolCallId,
  getTranscriptToolName,
  resolveEffectiveModelForSession
} from "@paopao/shared";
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
import { ThinkingPill } from "./ThinkingPill";
import { Composer } from "./Composer";
import { ModelSelector } from "./ModelSelector";

const FileChangeDiff = lazy(() =>
  import("./FileChangeDiff").then((module) => ({
    default: module.FileChangeDiff
  }))
);

const BOTTOM_TOLERANCE_PX = 1;
const EXPLORATION_TOOL_NAMES = new Set([
  "Read",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "ContextRead",
  "ContextSearch",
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
  historyRead: number;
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

export function formatDuration(start: string, end: string): string {
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();

  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    return "0s";
  }

  const durationMs = Math.max(0, endMs - startMs);
  const totalSeconds = Math.round(durationMs / 1000);

  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function getToolName(message: TranscriptMessageSnapshot): string | null {
  return getTranscriptToolName(message);
}

function getToolCallId(message: TranscriptMessageSnapshot): string | null {
  return getTranscriptToolCallId(message);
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
  const metadata = getTranscriptMessageMetadata(message);
  if (metadata?.source !== "subagent_completion") {
    return null;
  }

  const contentJson = metadata;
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

function shouldHideSubagentCompletionFromChat(message: TranscriptMessageSnapshot): boolean {
  const summary = getSubagentCompletionSummary(message);
  return summary?.agentType === "memory-extractor";
}

function getInputSummary(message: TranscriptMessageSnapshot | null | undefined): string | null {
  if (!message) {
    return null;
  }

  const metadata = getTranscriptMessageMetadata(message);
  return typeof metadata?.inputSummary === "string" ? (metadata.inputSummary as string) : null;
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
  const display = getTranscriptMessageMetadata(message)?.display;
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
  const toolResultMetadata = toolResult ? getTranscriptMessageMetadata(toolResult) : null;
  const llmContent = isRecord(toolResultMetadata?.llmContent)
    ? (toolResultMetadata.llmContent as Record<string, unknown>)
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

function buildPendingToolEntry(
  toolUse: TranscriptMessageSnapshot,
  isTurnRunning: boolean
): ProcessEntry {
  const toolName = getToolName(toolUse);
  const target = getToolTarget(toolUse, null);
  const inputSummary = getInputSummary(toolUse);

  if (!isTurnRunning) {
    return createActivityEntry(
      toolUse.id,
      toolName ? `已中断 ${toolName}` : "已中断操作",
      target ?? (inputSummary ? compactText(inputSummary, 90) : null),
      "neutral",
      toolUse.createdAt
    );
  }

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

  if (toolName === "BashOutput") {
    return createActivityEntry(
      toolUse.id,
      "正在查看后台进程",
      inputSummary ? compactText(inputSummary, 90) : null,
      "running",
      toolUse.createdAt
    );
  }

  if (toolName === "KillShell") {
    return createActivityEntry(
      toolUse.id,
      "正在终止后台进程",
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

  if (toolName === "MemoryDelete") {
    return createActivityEntry(toolUse.id, "正在删除记忆", null, "running", toolUse.createdAt);
  }

  if (toolName === "MemoryConsolidate") {
    return createActivityEntry(toolUse.id, "正在整理记忆", null, "running", toolUse.createdAt);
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
  const llmContent = isRecord(getTranscriptMessageMetadata(toolResult)?.llmContent)
    ? (getTranscriptMessageMetadata(toolResult)?.llmContent as Record<string, unknown>)
    : null;
  const target = getToolTarget(toolUse, toolResult);
  const isError = toolResult.kind === "error" || Boolean(llmContent?.is_error);
  const failureDetail = compactText(getTranscriptMessageText(toolResult), 110);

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
      isError ? failureDetail : bytesWritten ? `${bytesWritten} 字节` : null,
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

  if (toolName === "BashOutput") {
    const detail = getInputSummary(toolUse);
    return createActivityEntry(
      toolResult.id,
      isError ? "获取后台进程失败" : "已获取后台进程",
      isError ? failureDetail : detail ? compactText(detail, 90) : null,
      isError ? "error" : "neutral",
      toolResult.createdAt
    );
  }

  if (toolName === "KillShell") {
    const detail = getInputSummary(toolUse);
    return createActivityEntry(
      toolResult.id,
      isError ? "终止后台进程失败" : "已终止后台进程",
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
      isError ? failureDetail : compactText(getTranscriptMessageText(toolResult), 90),
      isError ? "error" : "success",
      toolResult.createdAt
    );
  }

  if (toolName === "MemoryDelete") {
    return createActivityEntry(
      toolResult.id,
      isError ? "记忆删除失败" : "已删除记忆",
      isError ? failureDetail : compactText(getTranscriptMessageText(toolResult), 90),
      isError ? "error" : "success",
      toolResult.createdAt
    );
  }

  if (toolName === "MemoryConsolidate") {
    return createActivityEntry(
      toolResult.id,
      isError ? "记忆整理失败" : "已整理记忆",
      compactText(getTranscriptMessageText(toolResult), 90),
      isError ? "error" : "neutral",
      toolResult.createdAt
    );
  }

  return createActivityEntry(
    toolResult.id,
    toolName ? `${isError ? "执行失败" : "已完成"} ${toolName}` : isError ? "执行失败" : "已完成操作",
    compactText(
      isError ? getTranscriptMessageText(toolResult) : getInputSummary(toolUse) ?? getTranscriptMessageText(toolResult),
      90
    ),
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

  const llmContent = isRecord(getTranscriptMessageMetadata(message)?.llmContent)
    ? (getTranscriptMessageMetadata(message)?.llmContent as Record<string, unknown>)
    : null;
  const aggregate: ExplorationAggregate = {
    key: message.id,
    tone: message.kind === "tool_use" ? "running" : "neutral",
    lastCreatedAt: message.createdAt,
    filesRead: 0,
    searches: 0,
    searchHits: 0,
    filesFound: 0,
    webPages: 0,
    historyRead: 0,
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

  if (toolName === "WebSearch" || toolName === "MemorySearch" || toolName === "ContextSearch") {
    aggregate.searches = 1;
    return aggregate;
  }

  if (toolName === "WebFetch") {
    aggregate.webPages = 1;
    return aggregate;
  }

  if (toolName === "ContextRead") {
    aggregate.historyRead = 1;
    return aggregate;
  }

  if (toolName === "MemoryRead") {
    aggregate.memoriesRead = 1;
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
    historyRead: current.historyRead + next.historyRead,
    memoriesRead: current.memoriesRead + next.memoriesRead,
    tasksChecked: current.tasksChecked + next.tasksChecked,
    hint: current.hint ?? next.hint
  };
}

function buildExplorationEntry(
  aggregate: ExplorationAggregate,
  isTurnRunning: boolean
): ProcessEntry {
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
  if (aggregate.historyRead > 0) {
    parts.push(`读取 ${aggregate.historyRead} 条会话历史`);
  }
  if (aggregate.memoriesRead > 0) {
    parts.push(`读取 ${aggregate.memoriesRead} 条记忆`);
  }
  if (aggregate.tasksChecked > 0) {
    parts.push(`检查 ${aggregate.tasksChecked} 个任务`);
  }

  const isRunningEntry = aggregate.tone === "running" && isTurnRunning;
  const title = isRunningEntry
    ? "正在探索"
    : aggregate.tone === "running"
      ? "已中断探索"
      : "已完成探索";

  return createActivityEntry(
    aggregate.key,
    title,
    parts.join("，") || aggregate.hint,
    isRunningEntry ? "running" : "neutral",
    aggregate.lastCreatedAt
  );
}

function buildProcessEntries(
  processMessages: TranscriptMessageSnapshot[],
  isTurnRunning: boolean
): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  const pendingToolUses = new Map<string, TranscriptMessageSnapshot>();
  const pendingToolUseOrder: TranscriptMessageSnapshot[] = [];
  let explorationAggregate: ExplorationAggregate | null = null;

  const flushExplorationAggregate = () => {
    if (!explorationAggregate) {
      return;
    }
    entries.push(buildExplorationEntry(explorationAggregate, isTurnRunning));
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
        entries.push(buildPendingToolEntry(message, isTurnRunning));
      }
      continue;
    }

    if (message.kind === "tool_result" || message.kind === "error") {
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
    entries.push(buildPendingToolEntry(toolUse, isTurnRunning));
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
      pendingTurn.userMessage.id ===
        messages.filter((message) => message.role === "user" && message.kind === "text").at(-1)?.id;

    items.push({
      type: "message",
      key: pendingTurn.userMessage.id,
      message: pendingTurn.userMessage
    });

    if (pendingTurn.processMessages.length > 0 || pendingTurn.finalMessage || isRunning) {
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
    if (getToolName(message) === "UpdatePlan" && message.kind !== "error") continue;
    if (shouldHideSubagentCompletionFromChat(message)) {
      continue;
    }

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

export const TurnExecutionDividerLabel = React.memo(function TurnExecutionDividerLabel({
  isRunning,
  startTime,
  endTime
}: {
  isRunning: boolean;
  startTime: string;
  endTime: string;
}) {
  const [currentNow, setCurrentNow] = useState(() => (isRunning ? new Date().toISOString() : ""));
  const isFirstMountRef = useRef(true);

  useEffect(() => {
    if (!isRunning) {
      return;
    }

    if (!isFirstMountRef.current) {
      setCurrentNow(new Date().toISOString());
    } else {
      isFirstMountRef.current = false;
    }

    const interval = setInterval(() => {
      setCurrentNow(new Date().toISOString());
    }, 1000);

    return () => {
      clearInterval(interval);
    };
  }, [isRunning]);

  const label = isRunning
    ? `处理中 · ${formatDuration(startTime, currentNow)}`
    : `处理完成 · ${formatDuration(startTime, endTime)}`;

  return <span>{label}</span>;
});

const ThoughtSandbox = React.memo(function ThoughtSandbox({
  content,
  isRunning
}: {
  content: string;
  isRunning: boolean;
}) {
  const [isUserExpanded, setIsUserExpanded] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);

  useEffect(() => {
    if (textRef.current && !isRunning) {
      setIsOverflowing(textRef.current.scrollHeight > 110);
    } else {
      setIsOverflowing(false);
    }
  }, [content, isRunning]);

  const normalizedText = content.trim();
  if (!normalizedText) {
    return null;
  }

  if (isRunning) {
    return (
      <article className="execution-process-line thought-live">
        <div className="execution-process-text">{normalizedText}</div>
      </article>
    );
  }

  const showCollapsed = !isUserExpanded && isOverflowing;

  return (
    <article
      className={`thought-sandbox-container ${
        showCollapsed ? "thought-sandbox-collapsed" : ""
      }`}
    >
      <div className="thought-collapsed">
        <div ref={textRef} className="execution-process-text">
          {normalizedText}
        </div>
      </div>
      {showCollapsed ? (
        <div className="thought-sandbox-fade-overlay">
          <button
            type="button"
            className="thought-sandbox-expand-btn"
            onClick={() => setIsUserExpanded(true)}
          >
            展开内心独白 (共 {normalizedText.length} 字)
          </button>
        </div>
      ) : null}
      {isUserExpanded && isOverflowing ? (
        <div style={{ display: "flex", justifyContent: "center", marginTop: "8px" }}>
          <button
            type="button"
            className="thought-sandbox-expand-btn"
            onClick={() => setIsUserExpanded(false)}
            style={{
              background: "rgba(15, 23, 42, 0.4)",
              border: "1px solid rgba(255, 255, 255, 0.04)"
            }}
          >
            收起内心独白
          </button>
        </div>
      ) : null}
    </article>
  );
});

const MessageCard = React.memo(function MessageCard({
  message,
  onOpenAttachment,
  onSaveAttachment,
  onEditResend,
  onRegenerate,
  onSelectSubagentSession,
  actionsDisabled = false,
  options
}: {
  message: TranscriptMessageSnapshot;
  onOpenAttachment?: (assetId: string) => void;
  onSaveAttachment?: (assetId: string) => void;
  onEditResend?: (message: TranscriptMessageSnapshot) => void;
  onRegenerate?: (message: TranscriptMessageSnapshot) => void;
  onSelectSubagentSession?: (sessionId: string) => void;
  actionsDisabled?: boolean;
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
  const thoughtText =
    message.thought ||
    (message.content ?? [])
      .filter((block): block is { type: "thinking"; thinking: string } => block.type === "thinking")
      .map((b) => b.thinking)
      .join("\n\n");

  const trace = ((message.metadata ?? message.contentJson) as Record<string, unknown> | null | undefined)?.trace as { durationMs?: number } | undefined;
  const durationMs = typeof trace?.durationMs === "number" ? trace.durationMs : undefined;

  return (
    <div className={`message-wrapper message-wrapper-${message.role}`}>
      <article
        className={`message-card message-${message.role}${subagentCompletion ? " message-subagent-completion" : ""}${options?.className ? ` ${options.className}` : ""}`}
      >
        {thoughtText ? <ThinkingPill thought={thoughtText} durationMs={durationMs} /> : null}
        {subagentCompletion ? (
          <div className="subagent-completion-card">
            <div className="subagent-completion-header">
              <div>
                <div className="section-label">↳ 委派子代理</div>
                <h3>{formatAgentTypeLabel(subagentCompletion.agentType)}</h3>
              </div>
              <span className={`badge badge-${
                subagentCompletion.status === "failed"
                  ? "failed"
                  : subagentCompletion.status === "cancelled"
                    ? "cancelled"
                    : "succeeded"
              }`}>
                {formatSubagentStatus(subagentCompletion.status)}
              </span>
            </div>
            <p>{subagentCompletion.summary}</p>
            <div className="subagent-completion-meta">
              <span>任务: {subagentCompletion.taskId}</span>
              <span>
                会话:{" "}
                <button
                  type="button"
                  onClick={() => onSelectSubagentSession?.(subagentCompletion.childSessionId)}
                  title="点击在侧边栏切换至该子代理会话"
                  style={{
                    color: "var(--accent-color, #3b82f6)",
                    background: "none",
                    border: "none",
                    cursor: "pointer",
                    textDecoration: "underline",
                    padding: 0,
                    fontSize: "inherit"
                  }}
                >
                  {subagentCompletion.childSessionId} ↗
                </button>
              </span>
              {subagentCompletion.riskLevel ? <span>风险: {subagentCompletion.riskLevel}</span> : null}
            </div>
            {subagentCompletion.changedFiles.length > 0 ? (
              <div className="subagent-completion-section">
                <span className="section-label">变更文件</span>
                <ul>
                  {subagentCompletion.changedFiles.map((filePath) => (
                    <li key={filePath}>{filePath}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {subagentCompletion.verification.length > 0 ? (
              <div className="subagent-completion-section">
                <span className="section-label">验证</span>
                <ul>
                  {subagentCompletion.verification.map((command) => (
                    <li key={command}>{command}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : (
          message.contentText.trim() ? <MessageContent content={message.contentText} /> : null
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
        {message.role === "user" && onEditResend && (
          <button
            type="button"
            className="message-copy-button"
            disabled={actionsDisabled}
            onClick={() => onEditResend(message)}
            title={actionsDisabled ? "会话执行中，暂不可编辑重发" : "撤回至此并重新编辑发送"}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
            </svg>
            编辑重发
          </button>
        )}
        {message.role === "assistant" && onRegenerate && (
          <button
            type="button"
            className="message-copy-button"
            disabled={actionsDisabled}
            onClick={() => onRegenerate(message)}
            title={actionsDisabled ? "会话执行中，暂不可重新生成" : "重新生成当前回答"}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="1 4 1 10 7 10" />
              <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
            </svg>
            重新生成
          </button>
        )}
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
  const verb = change.action === "created" ? "新建" : "修改";
  return `${verb} ${change.displayPath}`;
}

function formatSessionStatus(status: string | null | undefined): string {
  switch (status) {
    case "idle":
      return "空闲";
    case "resuming":
      return "恢复中";
    case "querying_model":
      return "请求模型中";
    case "executing_tool":
      return "执行工具中";
    case "waiting_user":
      return "等待输入";
    case "requires_action":
      return "需要确认";
    case "compacting":
      return "整理上下文中";
    case "retrying":
      return "重试中";
    case "error":
      return "执行异常";
    case "running":
      return "运行中";
    default:
      return status ?? "未知状态";
  }
}

function formatSubagentStatus(status: string): string {
  switch (status) {
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "running":
      return "运行中";
    default:
      return status;
  }
}

function formatAgentTypeLabel(agentType: string): string {
  const knownLabels: Record<string, string> = {
    "general-purpose": "通用工程代理",
    "explorer": "代码探索代理",
    "worker": "聚焦实现代理",
    "planner": "方案规划代理",
    "verifier": "独立验证代理",
    "memory-extractor": "记忆沉淀代理",
    "browser-operator": "浏览器操作员",
    "browser-form-filler": "浏览器表单填写器",
    "bug-triage": "缺陷分流器",
    "find-skills": "技能查找器",
    "release-readiness": "发布就绪检查器",
    "repo-onboarding": "仓库上手助手",
    "skill-creator": "技能创建器"
  };

  const normalized = agentType.toLowerCase();
  if (knownLabels[normalized]) {
    return knownLabels[normalized];
  }

  return agentType
    .split("-")
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

export function ChatPanel({
  onToggleSidebar,
  onOpenSettings
}: {
  onToggleSidebar?: () => void;
  onOpenSettings?: () => void;
}) {
  const session = usePaopaoSelector((state) => state.session);
  const appSettings = usePaopaoSelector((state) => state.appSettings);
  const workspaceId = usePaopaoSelector((state) => state.workspace?.id ?? null);
  const tasks = usePaopaoSelector(state => state.tasks);
  const messages = usePaopaoSelector((state) => state.messages);
  const streamingText = usePaopaoSelector((state) => state.streamingText);
  const streamingThought = usePaopaoSelector((state) => state.streamingThought);
  const streamingToolName = usePaopaoSelector((state) => state.streamingToolName);
  const streamingToolArguments = usePaopaoSelector((state) => state.streamingToolArguments);
  const isStreaming = usePaopaoSelector((state) => state.isStreaming);
  const pendingToolApprovals = usePaopaoSelector((state) => state.pendingToolApprovals);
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
  const [isTruncating, setIsTruncating] = useState(false);

  const handleEditResend = async (targetMessage: TranscriptMessageSnapshot) => {
    if (!workspaceId || !session?.id || disabled || isTruncating) return;
    const targetSequenceNo = targetMessage.sequenceNo - 1;
    setIsTruncating(true);
    try {
      await actions.truncateSessionAndRetry(workspaceId, session.id, targetSequenceNo);
      window.dispatchEvent(
        new CustomEvent("paopao:fill-composer", {
          detail: {
            text: targetMessage.contentText,
            attachments: targetMessage.attachments ?? []
          }
        })
      );
      toast.success("已撤回后续消息并已回填输入框，请修改后重发");
    } catch {
      // Error toast is already surfaced by paopaoStore.
    } finally {
      setIsTruncating(false);
    }
  };

  const handleRegenerate = async (targetMessage: TranscriptMessageSnapshot) => {
    if (!workspaceId || !session?.id || disabled || isTruncating) return;
    const messageIndex = messages.findIndex((m) => m.id === targetMessage.id);
    const priorMessages = messageIndex !== -1 ? messages.slice(0, messageIndex) : messages;
    const userMsg = [...priorMessages].reverse().find((m) => m.role === "user");
    if (!userMsg) {
      toast.error("未找到对应的用户提问");
      return;
    }
    const attachments = (userMsg.attachments ?? [])
      .filter((att) => Boolean(att && att.storagePath))
      .map((att) => ({
        kind: "local_file" as const,
        localPath: att.storagePath,
        originalName: att.originalName || att.name,
        mimeType: att.mimeType
      }));
    setIsTruncating(true);
    try {
      await actions.truncateSessionAndRetry(
        workspaceId,
        session.id,
        userMsg.sequenceNo - 1,
        userMsg.contentText,
        attachments.length > 0 ? attachments : undefined
      );
      toast.success("正在重新生成当前轮次回复...");
    } catch {
      // Error toast is already surfaced by paopaoStore.
    } finally {
      setIsTruncating(false);
    }
  };

  const renderItems = useMemo<PreparedRenderItem[]>(() => {
    return buildRenderItems(messages, session?.status).map((item) =>
      item.type === "turn"
        ? {
            ...item,
            processEntries: buildProcessEntries(item.processMessages, item.isRunning)
          }
        : item
    );
  }, [messages, session?.status]);

  const effectiveModelSelection = useMemo(
    () => resolveEffectiveModelForSession(appSettings, session),
    [appSettings, session]
  );

  const contextUsage = useMemo(() => {
    const activeLimitTokens =
      effectiveModelSelection?.model.contextWindowTokens ?? appSettings.llmContextWindowTokens;
    const activeMaxOutputTokens =
      effectiveModelSelection?.model.maxOutputTokens ?? appSettings.llmMaxOutputTokens;

    if (session?.contextUsage) {
      if (
        session.contextUsage.limitTokens === activeLimitTokens &&
        session.contextUsage.reservedOutputTokens === activeMaxOutputTokens
      ) {
        return session.contextUsage;
      }

      const usedTokens = session.contextUsage.usedTokens;
      return {
        usedTokens,
        limitTokens: activeLimitTokens,
        usagePercent: activeLimitTokens > 0 ? (usedTokens / activeLimitTokens) * 100 : 0,
        reservedOutputTokens: activeMaxOutputTokens,
        effectiveWindowTokens: Math.max(1_024, activeLimitTokens - activeMaxOutputTokens)
      };
    }

    if (!session) {
      return null;
    }

    if (session.messageCount === 0) {
      return buildFallbackContextUsage(activeLimitTokens, activeMaxOutputTokens);
    }

    return null;
  }, [
    appSettings.llmContextWindowTokens,
    appSettings.llmMaxOutputTokens,
    effectiveModelSelection,
    session
  ]);
  const hasLiveStreamingContent = Boolean(
    isStreaming || streamingText || streamingThought || streamingToolName || streamingToolArguments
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

  // 流式行可能比视口还高，追加到末尾的内容不应推走正在阅读的文字。
  rowVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    item.key !== "streaming-preview" && item.start < (instance.scrollOffset ?? 0);

  const totalSize = rowVirtualizer.getTotalSize();

  function syncPinnedState(nextValue: boolean): void {
    pinnedToBottomRef.current = nextValue;
    setIsPinnedToBottom((current) => (current === nextValue ? current : nextValue));
    if (nextValue) {
      setHasUnseenUpdates(false);
    }
  }

  useLayoutEffect(() => {
    previousRunningTurnsRef.current = {};
    pinnedToBottomRef.current = true;
    setExpandedTurns({});
    setExpandedFileChanges({});
    setIsPinnedToBottom(true);
    setHasUnseenUpdates(false);
    setCopiedSessionId(null);
  }, [session?.id]);

  // 仅在虚拟列表提交新高度后跟随，避免跨帧定位覆盖用户的滚动。
  useLayoutEffect(() => {
    const element = messageListRef.current;
    if (element && pinnedToBottomRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [session?.id, totalSize, isPinnedToBottom]);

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
    if (!pinnedToBottomRef.current && (messages.length > 0 || hasLiveStreamingContent)) {
      setHasUnseenUpdates(true);
    }
  }, [
    messages,
    streamingText,
    streamingThought,
    streamingToolName,
    streamingToolArguments,
    isStreaming,
    hasLiveStreamingContent
  ]);

  function handleMessageListScroll(): void {
    const element = messageListRef.current;
    if (!element) {
      return;
    }

    const distanceToBottom = element.scrollHeight - element.clientHeight - element.scrollTop;
    syncPinnedState(distanceToBottom <= BOTTOM_TOLERANCE_PX);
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
      toast.error(error instanceof Error ? error.message : "复制会话 ID 失败。");
    }
  }

  const hasActiveRunningTurn = useMemo(
    () => renderItems.some((item) => item.type === "turn" && item.isRunning),
    [renderItems]
  );

  function renderListItemContent(listItem: RenderListItem): React.ReactNode {
    if (listItem.type === "streaming") {
      const showStreamingHeader = !hasActiveRunningTurn;
      const showStreamingToolLine = Boolean(streamingToolName || streamingToolArguments);

      return (
        <section className="message-turn">
          {showStreamingHeader || showStreamingToolLine ? (
            <div className="execution-shell">
              {showStreamingHeader ? (
                <div className="execution-divider">
                  <span>处理中</span>
                </div>
              ) : null}

              {showStreamingToolLine ? (
                <div className="execution-steps">
                  <article className="execution-process-line execution-process-line-activity execution-process-line-running">
                    <div className="execution-process-text">
                      <span className="live-pulse-indicator" />
                      {normalizeProcessText(
                        streamingToolArguments
                          ? `${streamingToolName ? `正在准备 ${streamingToolName}` : "正在准备工具调用"}：${compactText(streamingToolArguments, 120)}`
                          : streamingToolName
                            ? `正在准备 ${streamingToolName}`
                            : "正在准备工具调用"
                      )}
                    </div>
                  </article>
                </div>
              ) : null}
            </div>
          ) : null}

          {streamingThought ? (
            <div style={{ marginBottom: "8px" }}>
              <ThinkingPill thought={streamingThought} isStreaming={true} />
            </div>
          ) : null}

          {streamingText ? (
            <article className="execution-process-line thought-live">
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
          actionsDisabled={disabled || isTruncating}
          onEditResend={(msg) => void handleEditResend(msg)}
          onRegenerate={(msg) => void handleRegenerate(msg)}
          onSelectSubagentSession={(childId) => {
            if (workspaceId) {
              void actions.selectSession(workspaceId, childId);
            }
          }}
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

    const isExpanded = expandedTurns[item.turnId] ?? false;
    const displayedFinalMessage = item.finalMessage
      ? getDisplayedTurnMessage({
          finalMessage: item.finalMessage,
          processMessages: item.processMessages,
          userMessage: item.userMessage
        })
      : null;
    const lastVisibleMessage =
      displayedFinalMessage ?? item.processMessages[item.processMessages.length - 1] ?? item.userMessage;
    const showProcessDetails = !item.isRunning && item.finalMessage !== null && item.processMessages.length > 0;
    const shouldShowSteps = item.isRunning || (showProcessDetails && isExpanded);

    return (
      <section className="message-turn">
        <TaskPlanCard task={tasks.find(task => task.planPromptId && task.sessionId === item.userMessage.sessionId && task.planPromptId === item.userMessage.promptId)} />
        {item.isRunning || showProcessDetails ? (
          <div className="execution-shell">
            <div className="execution-divider">
              <TurnExecutionDividerLabel
                isRunning={item.isRunning}
                startTime={item.userMessage.createdAt}
                endTime={lastVisibleMessage.createdAt}
              />
            </div>

            {!item.isRunning ? (
              <button
                type="button"
                className="execution-toggle"
                onClick={() => toggleTurn(item.turnId)}
                aria-expanded={isExpanded}
              >
                <span className="execution-toggle-label">
                  <span>处理过程</span>
                </span>
                <span className="execution-toggle-action">
                  {isExpanded ? "收起" : "展开"}
                  <ChevronIcon expanded={isExpanded} />
                </span>
              </button>
            ) : null}

            {shouldShowSteps ? (
              <div className="execution-steps">
                {item.isRunning && item.processEntries.length === 0 && !hasLiveStreamingContent ? (
                  <article className="execution-process-line execution-process-line-activity execution-process-line-running">
                    <div className="execution-process-text">
                      <span className="live-pulse-indicator" />
                      模型思考中...
                    </div>
                  </article>
                ) : null}
                {item.processEntries.map((entry) => {
                  if (entry.type === "thought") {
                    return (
                      <ThoughtSandbox
                        key={entry.key}
                        content={entry.message.contentText}
                        isRunning={item.isRunning}
                      />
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
                      <div className="execution-process-text">
                        {entry.tone === "running" ? (
                          <span className="live-pulse-indicator" />
                        ) : null}
                        {formatActivityLine(entry)}
                      </div>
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
            actionsDisabled={disabled || isTruncating}
            onEditResend={(msg) => void handleEditResend(msg)}
            onRegenerate={(msg) => void handleRegenerate(msg)}
            onSelectSubagentSession={(childId) => {
            if (workspaceId) {
              void actions.selectSession(workspaceId, childId);
            }
          }}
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
              <button onClick={onToggleSidebar} className="icon-button" title="切换侧边栏（Cmd+B）">
                <PanelLeftIcon />
              </button>
            ) : null}
            <div className="chat-panel-title-block">
              <div className="section-label">会话</div>
              <h2>{session?.title ?? "对话"}</h2>
              {session?.id ? (
                <div className="session-id-row">
                  <button
                    type="button"
                    className="session-id-button"
                    onClick={() => void handleCopySessionId()}
                    title="复制会话 ID"
                  >
                    <span className="session-id-label">ID</span>
                    <span className="session-id-value">{session.id}</span>
                  </button>
                  <span className={`session-id-feedback ${copiedSessionId === session.id ? "visible" : ""}`}>
                    已复制
                  </span>
                </div>
              ) : null}
              {session?.kind === "sidechain" && session.parentSessionId && workspaceId ? (
                <div style={{ marginTop: "4px" }}>
                  <button
                    type="button"
                    className="session-id-button"
                    style={{ color: "var(--accent, #3b82f6)", cursor: "pointer", fontWeight: 500 }}
                    onClick={() => void actions.selectSession(workspaceId, session.parentSessionId!)}
                    title="返回主会话"
                  >
                    <span>← 返回主会话</span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>
            <div className="chat-panel-header-meta">
              <div className="section-label">{formatSessionStatus(session?.status)}</div>
            {contextUsage ? (
              <div
                className={`context-usage-pill context-usage-${getContextUsageTone(
                  contextUsage.usagePercent
                )}`}
                title={[
                  `上下文已用 ${formatTokenCount(contextUsage.usedTokens)} / ${formatTokenCount(
                    contextUsage.limitTokens
                  )} 令牌`,
                  `占用率 ${formatUsagePercent(contextUsage.usagePercent)}`,
                  `安全输入预算 ${formatTokenCount(contextUsage.effectiveWindowTokens)} 令牌`,
                  `预留输出 ${formatTokenCount(contextUsage.reservedOutputTokens)} 令牌`
                ].join("\n")}
              >
                <span className="context-usage-pill-label">上下文</span>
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
      </div>

      <div
        ref={messageListRef}
        className="message-list"
        onScroll={handleMessageListScroll}
        onWheel={({ deltaY, currentTarget }) => {
          if (deltaY < 0 && currentTarget.scrollTop > 0 && pinnedToBottomRef.current) {
            syncPinnedState(false);
          }
        }}
      >
        {renderListItems.length === 0 ? (
          <div className="empty-state premium-empty">
            <div className="sparkle-icon">✨</div>
            <h3>欢迎使用泡泡Bot</h3>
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
              height: `${totalSize}px`,
              flexShrink: 0,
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
            onClick={() => syncPinnedState(true)}
          >
            回到最新
          </button>
        ) : null}
      </div>

      {pendingToolApprovals
        .filter((approval) => approval.sessionId === session?.id)
        .map((approval) => (
          <div
            key={approval.approvalId}
            className="tool-approval-banner"
            style={{
              margin: "0 16px 8px",
              padding: "12px 14px",
              borderRadius: "10px",
              border: "1px solid rgba(245, 158, 11, 0.45)",
              background: "rgba(245, 158, 11, 0.08)",
              display: "flex",
              flexDirection: "column",
              gap: "8px"
            }}
          >
            <div style={{ fontSize: "13px", fontWeight: 600 }}>
              需要安全确认：{approval.toolName}
            </div>
            <div style={{ fontSize: "12px", opacity: 0.9 }}>
              {approval.reason}
            </div>
            {approval.inputSummary ? (
              <code style={{ fontSize: "11px", opacity: 0.8, wordBreak: "break-all" }}>
                {approval.inputSummary}
              </code>
            ) : null}
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  void actions.resolveToolApproval(
                    approval.workspaceId,
                    approval.sessionId,
                    approval.approvalId,
                    "approve_once"
                  )
                }
              >
                批准本次
              </button>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  void actions.resolveToolApproval(
                    approval.workspaceId,
                    approval.sessionId,
                    approval.approvalId,
                    "approve_session"
                  )
                }
              >
                本会话同类放行
              </button>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  void actions.resolveToolApproval(
                    approval.workspaceId,
                    approval.sessionId,
                    approval.approvalId,
                    "deny"
                  )
                }
              >
                拒绝
              </button>
            </div>
          </div>
        ))}

      <Composer
        workspaceId={workspaceId}
        sessionId={session?.id ?? null}
        disabled={disabled}
        canCancel={canCancelSession}
        modelSelector={
          <ModelSelector
            models={appSettings.models}
            defaultModelId={appSettings.defaultModelId}
            selectedModel={effectiveModelSelection?.model ?? null}
            selectedEffort={effectiveModelSelection?.thinkingEffort ?? null}
            isFallback={effectiveModelSelection?.isFallback ?? false}
            disabled={disabled}
            onSelect={async (modelId, thinkingEffort) => {
              if (!workspaceId || !session?.id) {
                return;
              }
              await actions.updateSessionModel(workspaceId, session.id, modelId, thinkingEffort);
            }}
            onOpenSettings={() => onOpenSettings?.()}
          />
        }
        onSend={actions.sendMessage}
        onSlashAction={(commandId) => {
          if (commandId === "clear") {
            if (workspaceId) {
              void actions.createSession(workspaceId);
            }
            return;
          }
          if (commandId === "help") {
            toast.info("可用指令：/clear 新建会话；/plan、/review、/compact 可作为提示词前缀发送；键入 @ 可引用文件或技能。");
          }
        }}
        onCancel={
          canCancelSession && workspaceId && session
            ? () => actions.cancelSession(workspaceId, session.id)
            : undefined
        }
      />
    </section>
  );
}
