import fs from "node:fs";
import path from "node:path";
import type {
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

export class TranscriptStore {
  constructor(private readonly options: TranscriptStoreOptions) {}

  private getTranscriptPath(rootPath: string, sessionId: string): string {
    return path.join(
      this.options.dataRoot,
      "workspaces",
      this.options.workspaceIdFromRoot(rootPath),
      "transcripts",
      `${sessionId}.jsonl`
    );
  }

  private ensureTranscriptDir(rootPath: string): void {
    fs.mkdirSync(path.dirname(this.getTranscriptPath(rootPath, "placeholder")), {
      recursive: true
    });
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

    return lines.map(
      (line) => JSON.parse(line) as TranscriptMessageSnapshot
    );
  }

  appendMessage(
    rootPath: string,
    sessionId: string,
    input: AppendMessageInput
  ): TranscriptMessageSnapshot {
    this.ensureTranscriptDir(rootPath);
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

    fs.appendFileSync(
      this.getTranscriptPath(rootPath, sessionId),
      `${JSON.stringify(nextMessage)}\n`
    );

    return nextMessage;
  }
}
