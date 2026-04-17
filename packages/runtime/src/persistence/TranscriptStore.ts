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
};

type AppendMessageInput = {
  role: TranscriptMessageRole;
  kind: TranscriptMessageKind;
  content?: TranscriptContentBlock[];
  subtype?: string | null;
  metadata?: Record<string, unknown>;
  contentText?: string;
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

type PersistedTranscriptMessageSnapshot = Omit<TranscriptMessageSnapshot, "attachments"> & {
  attachments?: Array<AttachmentAssetSnapshot | PersistedAttachmentReference> | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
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

function normalizeMessage(parsed: TranscriptMessageSnapshot, previous?: TranscriptMessageSnapshot): TranscriptMessageSnapshot {
  const content =
    Array.isArray(parsed.content) && parsed.content.length > 0
      ? parsed.content
      : deriveContentFromLegacyInput({
          role: parsed.role,
          kind: parsed.kind,
          contentText: parsed.contentText,
          contentJson: parsed.contentJson ?? undefined,
          attachments: parsed.attachments ?? null
        });
  const metadata = parsed.metadata ?? parsed.contentJson ?? null;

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
    content,
    metadata,
    contentText: parsed.contentText ?? getTranscriptMessageText({ ...parsed, content, metadata }),
    contentJson: parsed.contentJson ?? metadata,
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

  private resolveTranscriptPath(rootPath: string, sessionId: string): string | null {
    return this.options.storageLayout.resolveTranscriptPath(
      rootPath,
      this.readSessionLocator(rootPath, sessionId)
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
    return {
      ...message,
      attachments: serializeAttachmentsForTranscript(message.attachments)
    };
  }

  listMessages(rootPath: string, sessionId: string): TranscriptMessageSnapshot[] {
    const transcriptPath = this.resolveTranscriptPath(rootPath, sessionId);
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      return [];
    }

    const lines = fs
      .readFileSync(transcriptPath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    const messages: TranscriptMessageSnapshot[] = [];
    const attachmentCache = new Map<string, AttachmentAssetSnapshot | null>();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as PersistedTranscriptMessageSnapshot;
        const previous = messages[messages.length - 1];
        messages.push(
          this.normalizePersistedMessage(rootPath, sessionId, parsed, previous, attachmentCache)
        );
      } catch {
        break;
      }
    }

    return messages;
  }

  listMessagesAfterSequence(
    rootPath: string,
    sessionId: string,
    sequenceNoExclusive: number
  ): TranscriptMessageSnapshot[] {
    return this.listMessages(rootPath, sessionId).filter(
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
    const existingMessages = this.listMessages(rootPath, sessionId);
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
    return normalized;
  }

  getRecoverySnapshot(
    rootPath: string,
    sessionId: string
  ): TranscriptSessionRecoverySnapshot | null {
    const storedMessages = this.listMessages(rootPath, sessionId);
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

    return trimmed.length > 80 ? `${trimmed.slice(0, 80).trim()}…` : trimmed;
  }

  readCompaction(rootPath: string, sessionId: string): SessionCompactionSnapshot | null {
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
  }
}
