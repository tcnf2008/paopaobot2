import fs from "node:fs";
import {
  getTranscriptMessagePromptText,
  getTranscriptMessageText,
  getTranscriptMessageTitleText,
  getTranscriptToolCallId,
  getTranscriptToolName
} from "@paopao/shared";
import type {
  AttachmentAssetSnapshot,
  SessionCompactionSnapshot,
  SessionSnapshot,
  TranscriptContentBlock,
  TranscriptMessageKind,
  TranscriptMessageRole,
  TranscriptMessageSnapshot
} from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout, type SessionLocator } from "./storageLayout.ts";
import { repairTranscriptForRuntime } from "../session/transcriptProtocol.ts";

type TranscriptStoreOptions = {
  createId: (prefix: string) => string;
  nowIso: () => string;
  storageLayout: StorageLayout;
  maxCachedSessions?: number;
  maxCachedMessages?: number;
  readChunkSizeBytes?: number;
};

const DEFAULT_MAX_CACHED_SESSIONS = 12;
const DEFAULT_MAX_CACHED_MESSAGES = 8_000;
const DEFAULT_READ_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;

const TRACE_REQUEST_SUMMARY_KEYS = [
  "provider",
  "model",
  "baseUrl",
  "modelId",
  "thinkingEffort",
  "iterationNo",
  "transcriptMessageCount",
  "compacted"
] as const;

const TRACE_RESPONSE_SUMMARY_KEYS = [
  "finishReason",
  "selectedToolName",
  "streamed",
  "transportResponseStatus"
] as const;

type AppendMessageInput = {
  role: TranscriptMessageRole;
  kind: TranscriptMessageKind;
  content?: TranscriptContentBlock[];
  subtype?: string | null;
  metadata?: Record<string, unknown>;
  contentText?: string;
  thought?: string | null;
  contentJson?: Record<string, unknown>;
  parentMessageId?: string | null;
  logicalParentMessageId?: string | null;
  breakParentChain?: boolean;
  isSidechain?: boolean;
  agentId?: string | null;
  taskId?: string | null;
  promptId?: string | null;
  attachments?: AttachmentAssetSnapshot[] | null;
};

type PersistedAttachmentReference = {
  assetId: string;
};

type PersistedTranscriptMessageSnapshot = Omit<TranscriptMessageSnapshot, "attachments" | "contentJson"> & {
  contentJson?: Record<string, unknown> | null;
  attachments?: Array<AttachmentAssetSnapshot | PersistedAttachmentReference> | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pickDefinedFields(
  source: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) {
      result[key] = source[key];
    }
  }
  return result;
}

/**
 * 将 QueryTurnTrace 压缩为轻量摘要，剥离每轮重复的大字段（systemPrompt、
 * transcriptMessages、toolDefinitionsJson、transportRequestBodyJson、transportResponseBodyText 等），
 * 仅保留 UI 与诊断需要的关键标量信息（如 durationMs、model、finishReason）。
 */
export function compactTraceForPersistence(trace: unknown): unknown {
  if (!isRecord(trace)) {
    return trace;
  }

  const compacted: Record<string, unknown> = {};
  if (typeof trace.durationMs === "number") {
    compacted.durationMs = trace.durationMs;
  }
  if (isRecord(trace.request)) {
    compacted.request = pickDefinedFields(trace.request, TRACE_REQUEST_SUMMARY_KEYS);
  }
  if (isRecord(trace.response)) {
    compacted.response = pickDefinedFields(trace.response, TRACE_RESPONSE_SUMMARY_KEYS);
  }
  return compacted;
}

function compactMessageMetadata(
  value: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!isRecord(value)) {
    return null;
  }
  if (!("trace" in value) || value.trace === undefined) {
    return value;
  }
  return {
    ...value,
    trace: compactTraceForPersistence(value.trace)
  };
}

function areJsonValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function isRedundantContentJson(
  metadata: Record<string, unknown> | null,
  contentJson: Record<string, unknown> | null
): boolean {
  if (!metadata || !contentJson) {
    return false;
  }
  if (metadata === contentJson) {
    return true;
  }
  const contentKeys = Object.keys(contentJson);
  if (
    contentKeys.length === 1 &&
    contentKeys[0] === "trace" &&
    "trace" in metadata &&
    areJsonValuesEqual(metadata.trace, contentJson.trace)
  ) {
    return true;
  }
  return areJsonValuesEqual(metadata, contentJson);
}

function isAttachmentSnapshot(value: unknown): value is AttachmentAssetSnapshot {
  return (
    isRecord(value) &&
    typeof value.assetId === "string" &&
    typeof value.workspaceId === "string" &&
    typeof value.sessionId === "string" &&
    typeof value.name === "string" &&
    typeof value.originalName === "string" &&
    typeof value.attachmentType === "string" &&
    typeof value.attachmentUri === "string" &&
    typeof value.mimeType === "string" &&
    (typeof value.extension === "string" || value.extension === null) &&
    typeof value.sizeBytes === "number" &&
    typeof value.createdAt === "string"
  );
}

function isAttachmentReference(value: unknown): value is PersistedAttachmentReference {
  return isRecord(value) && typeof value.assetId === "string" && Object.keys(value).length === 1;
}

function deriveContentFromLegacyInput(input: AppendMessageInput): TranscriptContentBlock[] {
  if (Array.isArray(input.content) && input.content.length > 0) {
    return input.content;
  }

  if (input.kind === "tool_use") {
    const metadata = input.metadata ?? input.contentJson ?? {};
    return [
      {
        type: "tool_use",
        id: typeof metadata.toolCallId === "string" ? metadata.toolCallId : "",
        name: typeof metadata.toolName === "string" ? metadata.toolName : "tool",
        input:
          metadata.input && typeof metadata.input === "object"
            ? (metadata.input as Record<string, unknown>)
            : {}
      }
    ];
  }

  if (input.kind === "tool_result" || input.kind === "error") {
    const metadata = input.metadata ?? input.contentJson ?? {};
    return [
      {
        type: "tool_result",
        tool_use_id: typeof metadata.toolCallId === "string" ? metadata.toolCallId : "",
        tool_name: typeof metadata.toolName === "string" ? metadata.toolName : null,
        content: input.contentText ?? "",
        is_error: input.kind === "error"
      }
    ];
  }

  return [
    {
      type: "text",
      text: input.contentText ?? ""
    }
  ];
}

function compactAndDeduplicateMetadata(
  rawMetadata: Record<string, unknown> | null | undefined,
  rawContentJson: Record<string, unknown> | null | undefined
): {
  metadata: Record<string, unknown> | null;
  deduplicatedContentJson: Record<string, unknown> | null;
} {
  const compactedMetadata = compactMessageMetadata(rawMetadata);
  const compactedContentJson = compactMessageMetadata(rawContentJson);
  const metadata = compactedMetadata ?? compactedContentJson ?? null;
  const deduplicatedContentJson =
    compactedContentJson && !isRedundantContentJson(metadata, compactedContentJson)
      ? compactedContentJson
      : null;
  return { metadata, deduplicatedContentJson };
}

function normalizeMessage(parsed: TranscriptMessageSnapshot, previous?: TranscriptMessageSnapshot): TranscriptMessageSnapshot {
  const content =
    Array.isArray(parsed.content) && parsed.content.length > 0
      ? parsed.content
      : deriveContentFromLegacyInput({
          role: parsed.role,
          kind: parsed.kind,
          contentText: parsed.contentText,
          metadata: parsed.metadata ?? undefined,
          contentJson: parsed.contentJson ?? undefined,
          attachments: parsed.attachments ?? null
        });
  const { metadata, deduplicatedContentJson } = compactAndDeduplicateMetadata(
    parsed.metadata,
    parsed.contentJson
  );
  const contentJson = deduplicatedContentJson ?? metadata;

  return {
    ...parsed,
    parentMessageId:
      parsed.parentMessageId === undefined ? previous?.id ?? null : parsed.parentMessageId,
    logicalParentMessageId:
      parsed.logicalParentMessageId === undefined ? null : parsed.logicalParentMessageId,
    isSidechain: parsed.isSidechain ?? false,
    agentId: parsed.agentId ?? null,
    taskId: parsed.taskId ?? null,
    promptId: parsed.promptId ?? null,
    subtype: parsed.subtype ?? null,
    thought: parsed.thought ?? null,
    content,
    metadata,
    contentText: parsed.contentText ?? getTranscriptMessageText({ ...parsed, content, metadata }),
    contentJson,
    attachments: Array.isArray(parsed.attachments) ? parsed.attachments : null
  };
}

function serializeAttachmentsForTranscript(
  attachments: AttachmentAssetSnapshot[] | null | undefined
): PersistedTranscriptMessageSnapshot["attachments"] {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return null;
  }

  return attachments.map((attachment) => ({ assetId: attachment.assetId }));
}

export type TranscriptSessionRecoverySnapshot = {
  sessionId: string;
  title: string | null;
  kind: SessionSnapshot["kind"];
  taskId: string | null;
  latestUserPrompt: string | null;
  latestPromptId: string | null;
  latestToolCallId: string | null;
  latestToolName: SessionSnapshot["latestToolName"];
  lastMessageAt: string;
  messageCount: number;
  updatedAt: string;
  status: SessionSnapshot["status"];
};

export class TranscriptStore {
  constructor(private readonly options: TranscriptStoreOptions) {}

  // Transcript JSONL files are append-only and read many times per turn
  // (loop repair, compaction check, visible view, every tool execution, ...).
  // Re-reading + re-parsing the whole file on each call is the dominant cost of
  // the agent loop, growing roughly quadratically over a session. Cache the
  // parsed messages per session in memory; appendMessage updates the cache by
  // reference, so it stays consistent without re-reading.
  private readonly messageCache = new Map<string, TranscriptMessageSnapshot[]>();

  // readCompaction is called every agent turn (and again during compaction
  // checks). Cache the parsed compaction per session; writeCompaction is the
  // only mutation path and refreshes it. null is a valid cached value (no
  // compaction yet), so compactionCacheKnown tracks which keys are resolved.
  private readonly compactionCache = new Map<string, SessionCompactionSnapshot | null>();
  private readonly compactionCacheKnown = new Set<string>();

  private messageCacheKey(rootPath: string, sessionId: string): string {
    return `${this.options.storageLayout.resolveWorkspaceId(rootPath)}#${sessionId}`;
  }

  private readSessionLocator(rootPath: string, sessionId: string): SessionLocator {
    const sessionPath = this.options.storageLayout.resolveSessionStatePath(rootPath, sessionId);
    if (!sessionPath || !fs.existsSync(sessionPath)) {
      return (
        this.options.storageLayout.findTranscriptLocator(rootPath, sessionId) ?? {
          sessionId,
          kind: "primary",
          parentSessionId: null
        }
      );
    }

    const session = JSON.parse(fs.readFileSync(sessionPath, "utf8")) as SessionSnapshot;
    return {
      sessionId,
      kind: session.kind,
      parentSessionId: session.parentSessionId
    };
  }

  private getWritableTranscriptPath(
    rootPath: string,
    sessionId: string,
    input?: Pick<AppendMessageInput, "isSidechain" | "agentId">
  ): string {
    const existing = this.resolveTranscriptPath(rootPath, sessionId);
    if (existing) {
      return existing;
    }

    if (input?.isSidechain) {
      const locator = this.readSessionLocator(rootPath, sessionId);
      if (locator.parentSessionId) {
        return this.options.storageLayout.getSubagentTranscriptPath(
          rootPath,
          locator.parentSessionId,
          input.agentId ?? sessionId
        );
      }
    }

    return this.options.storageLayout.getMainTranscriptPath(rootPath, sessionId);
  }

  private resolveTranscriptPath(
    rootPath: string,
    sessionId: string,
    knownLocator?: SessionLocator
  ): string | null {
    return this.options.storageLayout.resolveTranscriptPath(
      rootPath,
      knownLocator ?? this.readSessionLocator(rootPath, sessionId)
    );
  }

  private readAttachmentSnapshot(
    rootPath: string,
    sessionId: string,
    assetId: string
  ): AttachmentAssetSnapshot | null {
    const metaPath = this.options.storageLayout.getSessionAttachmentMetaPath(rootPath, sessionId, assetId);
    if (!fs.existsSync(metaPath)) {
      return null;
    }

    try {
      return JSON.parse(fs.readFileSync(metaPath, "utf8")) as AttachmentAssetSnapshot;
    } catch {
      return null;
    }
  }

  private hydrateAttachments(
    rootPath: string,
    sessionId: string,
    attachments: PersistedTranscriptMessageSnapshot["attachments"],
    cache: Map<string, AttachmentAssetSnapshot | null>
  ): AttachmentAssetSnapshot[] | null {
    if (!Array.isArray(attachments) || attachments.length === 0) {
      return null;
    }

    const hydrated: AttachmentAssetSnapshot[] = [];
    for (const attachment of attachments) {
      if (isAttachmentSnapshot(attachment)) {
        hydrated.push(attachment);
        continue;
      }

      if (!isAttachmentReference(attachment)) {
        continue;
      }

      if (cache.has(attachment.assetId)) {
        const cached = cache.get(attachment.assetId);
        if (cached) {
          hydrated.push(cached);
        }
        continue;
      }

      const resolved = this.readAttachmentSnapshot(rootPath, sessionId, attachment.assetId);
      cache.set(attachment.assetId, resolved);
      if (resolved) {
        hydrated.push(resolved);
      }
    }

    return hydrated.length > 0 ? hydrated : null;
  }

  private normalizePersistedMessage(
    rootPath: string,
    sessionId: string,
    parsed: PersistedTranscriptMessageSnapshot,
    previous?: TranscriptMessageSnapshot,
    attachmentCache?: Map<string, AttachmentAssetSnapshot | null>
  ): TranscriptMessageSnapshot {
    const attachments = this.hydrateAttachments(
      rootPath,
      sessionId,
      parsed.attachments ?? null,
      attachmentCache ?? new Map<string, AttachmentAssetSnapshot | null>()
    );

    return normalizeMessage(
      {
        ...parsed,
        attachments
      },
      previous
    );
  }

  private serializeMessageForTranscript(
    message: TranscriptMessageSnapshot
  ): PersistedTranscriptMessageSnapshot {
    // Keep transcript lines lightweight: the attachment payload lives in the
    // sidecar meta files, and the JSONL only stores stable attachment ids.
    // 同时压缩 trace 并避免将与 metadata 冗余的 contentJson 重复落盘。
    const { metadata, deduplicatedContentJson } = compactAndDeduplicateMetadata(
      message.metadata,
      message.contentJson
    );

    return {
      ...message,
      metadata,
      contentJson: deduplicatedContentJson ?? undefined,
      attachments: serializeAttachmentsForTranscript(message.attachments)
    };
  }

  private getMaxCachedSessions(): number {
    return Math.max(1, this.options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS);
  }

  private getMaxCachedMessages(): number {
    return Math.max(1, this.options.maxCachedMessages ?? DEFAULT_MAX_CACHED_MESSAGES);
  }

  private getReadChunkSizeBytes(): number {
    return Math.max(16, this.options.readChunkSizeBytes ?? DEFAULT_READ_CHUNK_SIZE_BYTES);
  }

  private touchMessageCacheEntry(key: string): TranscriptMessageSnapshot[] | undefined {
    const cached = this.messageCache.get(key);
    if (!cached) {
      return undefined;
    }
    this.messageCache.delete(key);
    this.messageCache.set(key, cached);
    return cached;
  }

  private setMessageCacheEntry(key: string, messages: TranscriptMessageSnapshot[]): void {
    this.messageCache.delete(key);
    this.messageCache.set(key, messages);
    this.evictOverflowCacheEntries(key);
  }

  private evictOverflowCacheEntries(protectedKey?: string): void {
    const maxSessions = this.getMaxCachedSessions();
    const maxMessages = this.getMaxCachedMessages();
    let totalMessages = 0;
    for (const entry of this.messageCache.values()) {
      totalMessages += entry.length;
    }

    if (this.messageCache.size <= maxSessions && totalMessages <= maxMessages) {
      return;
    }

    for (const [candidateKey, candidateMessages] of this.messageCache.entries()) {
      if (candidateKey === protectedKey) {
        continue;
      }
      if (this.messageCache.size <= maxSessions && totalMessages <= maxMessages) {
        break;
      }
      this.messageCache.delete(candidateKey);
      totalMessages -= candidateMessages.length;
    }
  }

  getCachedMessageCount(rootPath: string, sessionId: string): number | null {
    const key = this.messageCacheKey(rootPath, sessionId);
    const cached = this.messageCache.get(key);
    return cached ? cached.length : null;
  }

  evictSession(rootPath: string, sessionId: string): void {
    const key = this.messageCacheKey(rootPath, sessionId);
    this.messageCache.delete(key);
    this.compactionCache.delete(key);
    this.compactionCacheKnown.delete(key);
  }

  listMessages(rootPath: string, sessionId: string): TranscriptMessageSnapshot[] {
    return this.loadMessages(rootPath, sessionId);
  }

  private loadMessages(rootPath: string, sessionId: string): TranscriptMessageSnapshot[] {
    const key = this.messageCacheKey(rootPath, sessionId);
    const cached = this.touchMessageCacheEntry(key);
    if (cached) {
      return cached;
    }
    const messages = this.readMessagesFromDisk(rootPath, sessionId);
    this.setMessageCacheEntry(key, messages);
    return messages;
  }

  private forEachJsonlLine(
    filePath: string,
    chunkSize: number,
    onLine: (line: string) => boolean | void
  ): void {
    const fd = fs.openSync(filePath, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (stat.size <= 0) {
        return;
      }

      const bufferSize = Math.min(chunkSize, stat.size);
      const buffer = Buffer.allocUnsafe(bufferSize);
      let leftoverChunks: Buffer[] = [];
      let position = 0;

      while (position < stat.size) {
        const bytesToRead = Math.min(bufferSize, stat.size - position);
        const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, position);
        if (bytesRead <= 0) {
          break;
        }
        position += bytesRead;

        let lineStart = 0;
        for (let i = 0; i < bytesRead; i += 1) {
          if (buffer[i] !== 0x0a) {
            continue;
          }

          const slice = buffer.subarray(lineStart, i);
          lineStart = i + 1;
          let lineText: string;
          if (leftoverChunks.length > 0) {
            leftoverChunks.push(slice);
            lineText = Buffer.concat(leftoverChunks).toString("utf8").trim();
            leftoverChunks = [];
          } else {
            lineText = slice.toString("utf8").trim();
          }

          if (lineText && onLine(lineText) === false) {
            return;
          }
        }

        if (lineStart < bytesRead) {
          // 拷贝未闭合残片，避免下一轮 readSync 覆写共享底层 buffer
          leftoverChunks.push(Buffer.from(buffer.subarray(lineStart, bytesRead)));
        }
      }

      if (leftoverChunks.length > 0) {
        const lineText = Buffer.concat(leftoverChunks).toString("utf8").trim();
        if (lineText) {
          onLine(lineText);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  private readMessagesFromDisk(rootPath: string, sessionId: string): TranscriptMessageSnapshot[] {
    const transcriptPath = this.resolveTranscriptPath(rootPath, sessionId);
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      return [];
    }

    const messages: TranscriptMessageSnapshot[] = [];
    const attachmentCache = new Map<string, AttachmentAssetSnapshot | null>();
    this.forEachJsonlLine(transcriptPath, this.getReadChunkSizeBytes(), (line) => {
      try {
        const parsed = JSON.parse(line) as PersistedTranscriptMessageSnapshot;
        const previous = messages[messages.length - 1];
        messages.push(
          this.normalizePersistedMessage(rootPath, sessionId, parsed, previous, attachmentCache)
        );
      } catch {
        return false;
      }
    });

    return messages;
  }

  listMessagesAfterSequence(
    rootPath: string,
    sessionId: string,
    sequenceNoExclusive: number
  ): TranscriptMessageSnapshot[] {
    return this.loadMessages(rootPath, sessionId).filter(
      (message) => message.sequenceNo > sequenceNoExclusive
    );
  }

  appendMessage(
    rootPath: string,
    sessionId: string,
    input: AppendMessageInput
  ): TranscriptMessageSnapshot {
    const transcriptPath = this.getWritableTranscriptPath(rootPath, sessionId, input);
    this.options.storageLayout.ensureDir(transcriptPath);
    const existingMessages = this.loadMessages(rootPath, sessionId);
    const previousMessage = existingMessages[existingMessages.length - 1];
    const content = deriveContentFromLegacyInput(input);
    const metadata = input.metadata ?? input.contentJson ?? null;
    const nextMessage: TranscriptMessageSnapshot = {
      id: this.options.createId("msg"),
      sessionId,
      sequenceNo: existingMessages.length + 1,
      role: input.role,
      kind: input.kind,
      parentMessageId: input.breakParentChain
        ? (input.parentMessageId ?? null)
        : (input.parentMessageId ?? previousMessage?.id ?? null),
      logicalParentMessageId:
        input.logicalParentMessageId === undefined
          ? input.breakParentChain
            ? (previousMessage?.id ?? null)
            : null
          : input.logicalParentMessageId,
      isSidechain: input.isSidechain ?? false,
      agentId: input.agentId ?? null,
      taskId: input.taskId ?? null,
      promptId: input.promptId ?? null,
      subtype: input.subtype ?? null,
      thought: input.thought ?? null,
      content,
      metadata,
      contentText:
        input.contentText ??
        getTranscriptMessageText({
          id: "",
          sessionId,
          sequenceNo: 0,
          role: input.role,
          kind: input.kind,
          content,
          metadata,
          contentJson: metadata,
          createdAt: this.options.nowIso()
        } as TranscriptMessageSnapshot),
      contentJson: input.contentJson ?? metadata,
      attachments: input.attachments ?? null,
      createdAt: this.options.nowIso()
    };

    const normalized = normalizeMessage(nextMessage, previousMessage);
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify(this.serializeMessageForTranscript(normalized))}\n`
    );
    // Keep the in-memory cache in sync so subsequent reads don't re-parse the
    // whole file. existingMessages is the cached array reference (or a freshly
    // cached one when this is the first append for the session).
    existingMessages.push(normalized);
    this.setMessageCacheEntry(this.messageCacheKey(rootPath, sessionId), existingMessages);
    return normalized;
  }

  getRecoverySnapshot(
    rootPath: string,
    sessionId: string
  ): TranscriptSessionRecoverySnapshot | null {
    const key = this.messageCacheKey(rootPath, sessionId);
    // 若会话尚未缓存，直接流式读盘而不污染 LRU 缓存，避免启动扫描大量历史会话造成堆内存膨胀
    const storedMessages = this.messageCache.get(key) ?? this.readMessagesFromDisk(rootPath, sessionId);
    if (storedMessages.length === 0) {
      return null;
    }

    const repaired = repairTranscriptForRuntime({
      sessionId,
      messages: storedMessages
    });
    const messages = repaired.runtimeMessages;
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) {
      return null;
    }

    const firstUserMessage = messages.find(
      (message) =>
        message.role === "user" &&
        message.kind === "text" &&
        getTranscriptMessageTitleText(message).trim()
    );
    const latestUserMessage = [...messages]
      .reverse()
      .find(
        (message) =>
          message.role === "user" &&
          message.kind === "text" &&
          getTranscriptMessagePromptText(message).trim()
      );
    const unresolvedToolUses = new Map<
      string,
      {
        toolName: SessionSnapshot["latestToolName"];
      }
    >();

    for (const message of messages) {
      const toolCallId = getTranscriptToolCallId(message);
      if (!toolCallId) {
        continue;
      }

      if (message.role === "assistant" && message.kind === "tool_use") {
        unresolvedToolUses.set(toolCallId, {
          toolName: getTranscriptToolName(message) as SessionSnapshot["latestToolName"] | null
        });
        continue;
      }

      if (message.role === "tool" || message.kind === "tool_result" || message.kind === "error") {
        unresolvedToolUses.delete(toolCallId);
      }
    }

    const latestPendingToolEntry = [...unresolvedToolUses.entries()].at(-1) ?? null;

    return {
      sessionId,
      title: this.toSessionTitle(
        getTranscriptMessageTitleText(firstUserMessage ?? latestUserMessage).trim() || null
      ),
      kind: messages.some((message) => message.isSidechain) ? "sidechain" : "primary",
      taskId:
        [...messages].reverse().find((message) => message.taskId)?.taskId ?? null,
      latestUserPrompt: latestUserMessage ? getTranscriptMessagePromptText(latestUserMessage) : null,
      latestPromptId:
        latestUserMessage?.promptId ??
        [...messages].reverse().find((message) => message.promptId)?.promptId ??
        null,
      latestToolCallId: latestPendingToolEntry?.[0] ?? null,
      latestToolName: latestPendingToolEntry?.[1].toolName ?? null,
      lastMessageAt: lastMessage.createdAt,
      messageCount: lastMessage.sequenceNo,
      updatedAt: lastMessage.createdAt,
      status: this.inferStatusFromMessages(
        messages,
        latestPendingToolEntry !== null,
        repaired.hadTrailingUserMessage
      )
    };
  }

  private inferStatusFromMessages(
    messages: TranscriptMessageSnapshot[],
    hasPendingToolCall: boolean,
    hadTrailingUserMessage = false
  ): SessionSnapshot["status"] {
    if (messages.length === 0) {
      return "idle";
    }

    if (hadTrailingUserMessage) {
      return "resuming";
    }

    if (hasPendingToolCall) {
      return "retrying";
    }

    const lastMessage = messages[messages.length - 1];
    if (lastMessage.role === "user" && lastMessage.kind === "text") {
      return "resuming";
    }
    if (lastMessage.role === "tool" || lastMessage.kind === "tool_result" || lastMessage.kind === "error") {
      return "retrying";
    }
    if (lastMessage.role === "assistant" && lastMessage.kind === "status") {
      return "waiting_user";
    }

    return "idle";
  }

  private toSessionTitle(prompt: string | null): string | null {
    const trimmed = prompt?.trim();
    if (!trimmed) {
      return null;
    }

    return trimmed.length > 80 ? `${trimmed.slice(0, 80).trim()}...` : trimmed;
  }

  readCompaction(rootPath: string, sessionId: string): SessionCompactionSnapshot | null {
    const key = this.messageCacheKey(rootPath, sessionId);
    if (this.compactionCacheKnown.has(key)) {
      return this.compactionCache.get(key) ?? null;
    }

    const compaction = this.readCompactionFromDisk(rootPath, sessionId);
    this.compactionCacheKnown.add(key);
    this.compactionCache.set(key, compaction);
    return compaction;
  }

  private readCompactionFromDisk(
    rootPath: string,
    sessionId: string
  ): SessionCompactionSnapshot | null {
    const compactionPath = this.options.storageLayout.resolveCompactionPath(rootPath, sessionId);
    if (!compactionPath || !fs.existsSync(compactionPath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(compactionPath, "utf8")) as SessionCompactionSnapshot;
  }

  writeCompaction(rootPath: string, compaction: SessionCompactionSnapshot): void {
    const compactionPath = this.options.storageLayout.getCompactionPath(rootPath, compaction.sessionId);
    this.options.storageLayout.ensureDir(compactionPath);
    writeJsonAtomic(compactionPath, compaction);
    const key = this.messageCacheKey(rootPath, compaction.sessionId);
    this.compactionCacheKnown.add(key);
    this.compactionCache.set(key, compaction);
  }

  truncateMessages(
    rootPath: string,
    sessionId: string,
    upToSequenceNo: number
  ): TranscriptMessageSnapshot[] {
    const existingMessages = this.loadMessages(rootPath, sessionId);
    const keptMessages = existingMessages.filter(
      (message) => message.sequenceNo <= upToSequenceNo
    );

    if (keptMessages.length === existingMessages.length) {
      return keptMessages;
    }

    const transcriptPath = this.resolveTranscriptPath(rootPath, sessionId);
    if (transcriptPath && fs.existsSync(transcriptPath)) {
      const serialized =
        keptMessages
          .map((msg) => JSON.stringify(this.serializeMessageForTranscript(msg)))
          .join("\n") + (keptMessages.length > 0 ? "\n" : "");
      const tempPath = `${transcriptPath}.tmp-${Date.now()}`;
      fs.writeFileSync(tempPath, serialized, "utf8");
      fs.renameSync(tempPath, transcriptPath);
    }

    const key = this.messageCacheKey(rootPath, sessionId);
    this.setMessageCacheEntry(key, keptMessages);

    // 如果 compaction 超出截断范围，清空旧 compaction 避免混乱
    const existingCompaction = this.readCompaction(rootPath, sessionId);
    if (existingCompaction && existingCompaction.upToSequenceNo > upToSequenceNo) {
      const compactionPath = this.options.storageLayout.resolveCompactionPath(rootPath, sessionId);
      if (compactionPath && fs.existsSync(compactionPath)) {
        try {
          fs.unlinkSync(compactionPath);
        } catch {}
      }
      this.compactionCache.delete(key);
      this.compactionCacheKnown.delete(key);
    }

    return keptMessages;
  }
}
