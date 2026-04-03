import fs from "node:fs";
import path from "node:path";
import type {
  SessionCompactionSnapshot,
  TranscriptMessageKind,
  TranscriptMessageRole,
  TranscriptMessageSnapshot
} from "@paopao/shared";

type TranscriptStoreOptions = {
  dataRoot: string;
  createId: (prefix: string) => string;
  nowIso: () => string;
  workspaceIdFromRoot: (rootPath: string) => string;
};

type AppendMessageInput = {
  role: TranscriptMessageRole;
  kind: TranscriptMessageKind;
  contentText: string;
  contentJson?: Record<string, unknown>;
};

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tempPath = `${filePath}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tempPath, JSON.stringify(value, null, 2));
  fs.renameSync(tempPath, filePath);
}

export class TranscriptStore {
  constructor(private readonly options: TranscriptStoreOptions) {}

  private getWorkspaceDir(rootPath: string): string {
    return path.join(
      this.options.dataRoot,
      "workspaces",
      this.options.workspaceIdFromRoot(rootPath)
    );
  }

  private getTranscriptPath(rootPath: string, sessionId: string): string {
    return path.join(this.getWorkspaceDir(rootPath), "transcripts", `${sessionId}.jsonl`);
  }

  private getCompactionPath(rootPath: string, sessionId: string): string {
    return path.join(this.getWorkspaceDir(rootPath), "compactions", `${sessionId}.json`);
  }

  private ensureWorkspaceDirs(rootPath: string): void {
    fs.mkdirSync(path.join(this.getWorkspaceDir(rootPath), "transcripts"), { recursive: true });
    fs.mkdirSync(path.join(this.getWorkspaceDir(rootPath), "compactions"), { recursive: true });
  }

  listMessages(rootPath: string, sessionId: string): TranscriptMessageSnapshot[] {
    const transcriptPath = this.getTranscriptPath(rootPath, sessionId);
    if (!fs.existsSync(transcriptPath)) {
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
        messages.push(JSON.parse(line) as TranscriptMessageSnapshot);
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
    this.ensureWorkspaceDirs(rootPath);
    const existingMessages = this.listMessages(rootPath, sessionId);
    const nextMessage: TranscriptMessageSnapshot = {
      id: this.options.createId("msg"),
      sessionId,
      sequenceNo: existingMessages.length + 1,
      role: input.role,
      kind: input.kind,
      contentText: input.contentText,
      contentJson: input.contentJson ?? null,
      createdAt: this.options.nowIso()
    };

    fs.appendFileSync(this.getTranscriptPath(rootPath, sessionId), `${JSON.stringify(nextMessage)}\n`);
    return nextMessage;
  }

  readCompaction(rootPath: string, sessionId: string): SessionCompactionSnapshot | null {
    const compactionPath = this.getCompactionPath(rootPath, sessionId);
    if (!fs.existsSync(compactionPath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(compactionPath, "utf8")) as SessionCompactionSnapshot;
  }

  writeCompaction(rootPath: string, compaction: SessionCompactionSnapshot): void {
    this.ensureWorkspaceDirs(rootPath);
    writeJsonAtomic(this.getCompactionPath(rootPath, compaction.sessionId), compaction);
  }
}
