import fs from "node:fs";
import {
  getTranscriptMessageText,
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
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as TranscriptMessageSnapshot;
        const previous = messages[messages.length - 1];
        messages.push(normalizeMessage(parsed, previous));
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
    fs.appendFileSync(transcriptPath, `${JSON.stringify(normalized)}\n`);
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

    const firstUserText = messages.find(
      (message) => message.role === "user" && message.kind === "text" && message.contentText.trim()
    )?.contentText;
    const latestUserMessage = [...messages]
      .reverse()
      .find((message) => message.role === "user" && message.kind === "text" && message.contentText.trim());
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
      title: this.toSessionTitle(firstUserText ?? latestUserMessage?.contentText ?? null),
      kind: messages.some((message) => message.isSidechain) ? "sidechain" : "primary",
      taskId:
        [...messages].reverse().find((message) => message.taskId)?.taskId ?? null,
      latestUserPrompt: latestUserMessage?.contentText ?? null,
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
