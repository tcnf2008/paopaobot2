import fs from "node:fs";
import type {
  AttachmentAssetSnapshot,
  SessionCompactionSnapshot,
  SessionSnapshot,
  TranscriptMessageKind,
  TranscriptMessageRole,
  TranscriptMessageSnapshot
} from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout, type SessionLocator } from "./storageLayout.ts";
import { repairTranscriptForRuntime, getToolCallId } from "../session/transcriptProtocol.ts";

type TranscriptStoreOptions = {
  createId: (prefix: string) => string;
  nowIso: () => string;
  storageLayout: StorageLayout;
};

type AppendMessageInput = {
  role: TranscriptMessageRole;
  kind: TranscriptMessageKind;
  contentText: string;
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

  private migrateLegacyTranscriptIfNeeded(rootPath: string, sessionId: string, targetPath: string): void {
    if (fs.existsSync(targetPath)) {
      return;
    }

    const legacyPath = this.options.storageLayout.getLegacyTranscriptPath(rootPath, sessionId);
    if (!fs.existsSync(legacyPath)) {
      return;
    }

    this.options.storageLayout.ensureDir(targetPath);
    fs.copyFileSync(legacyPath, targetPath);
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
        messages.push({
          ...parsed,
          parentMessageId:
            parsed.parentMessageId === undefined ? previous?.id ?? null : parsed.parentMessageId,
          logicalParentMessageId:
            parsed.logicalParentMessageId === undefined ? null : parsed.logicalParentMessageId,
          isSidechain: parsed.isSidechain ?? false,
          agentId: parsed.agentId ?? null,
          taskId: parsed.taskId ?? null,
          promptId: parsed.promptId ?? null,
          attachments: Array.isArray(parsed.attachments) ? parsed.attachments : null
        });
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
    this.migrateLegacyTranscriptIfNeeded(rootPath, sessionId, transcriptPath);
    this.options.storageLayout.ensureDir(transcriptPath);
    const existingMessages = this.listMessages(rootPath, sessionId);
    const previousMessage = existingMessages[existingMessages.length - 1];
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
      contentText: input.contentText,
      contentJson: input.contentJson ?? null,
      attachments: input.attachments ?? null,
      createdAt: this.options.nowIso()
    };

    fs.appendFileSync(transcriptPath, `${JSON.stringify(nextMessage)}\n`);
    return nextMessage;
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

    const firstUserText = messages.find(
      (message) => message.role === "user" && message.kind === "text" && message.contentText.trim()
    )?.contentText;
    const latestUserMessage = [...messages]
      .reverse()
      .find((message) => message.role === "user" && message.kind === "text" && message.contentText.trim());
    const lastMessage = messages[messages.length - 1];
    const unresolvedToolUses = new Map<
      string,
      {
        toolName: SessionSnapshot["latestToolName"];
      }
    >();

    for (const message of messages) {
      const toolCallId = getToolCallId(message);
      if (!toolCallId) {
        continue;
      }

      if (message.role === "assistant" && message.kind === "tool_use") {
        unresolvedToolUses.set(toolCallId, {
          toolName:
            typeof message.contentJson?.toolName === "string"
              ? (message.contentJson.toolName as SessionSnapshot["latestToolName"])
              : null
        });
        continue;
      }

      if (message.role === "tool") {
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
    if (lastMessage.role === "user") {
      return "resuming";
    }
    if (lastMessage.role === "tool") {
      return "retrying";
    }
    if (lastMessage.role === "assistant" && lastMessage.kind === "status") {
      return "waiting_user";
    }
    if (lastMessage.role === "assistant" && lastMessage.kind === "error") {
      return "error";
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
