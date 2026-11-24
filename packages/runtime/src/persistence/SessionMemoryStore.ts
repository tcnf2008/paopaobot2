import fs from "node:fs";
import { StorageLayout } from "./storageLayout.ts";

const SESSION_MEMORY_MARKER = "paopao-session-memory";

export type SessionMemorySnapshot = {
  sessionId: string;
  upToSequenceNo: number;
  content: string;
  updatedAt: string;
};

type SessionMemoryStoreOptions = {
  nowIso: () => string;
  storageLayout: StorageLayout;
};

function buildMarker(snapshot: Pick<SessionMemorySnapshot, "sessionId" | "upToSequenceNo" | "updatedAt">): string {
  return `<!-- ${SESSION_MEMORY_MARKER}: ${JSON.stringify(snapshot)} -->`;
}

function parseMemoryFile(raw: string, sessionId: string): SessionMemorySnapshot {
  const lines = raw.split("\n");
  const firstLine = lines[0]?.trim() ?? "";
  const markerPrefix = `<!-- ${SESSION_MEMORY_MARKER}:`;
  if (firstLine.startsWith(markerPrefix) && firstLine.endsWith("-->")) {
    const jsonText = firstLine.slice(markerPrefix.length, -3).trim();
    try {
      const metadata = JSON.parse(jsonText) as {
        sessionId?: string;
        upToSequenceNo?: number;
        updatedAt?: string;
      };
      return {
        sessionId: metadata.sessionId ?? sessionId,
        upToSequenceNo: metadata.upToSequenceNo ?? 0,
        updatedAt: metadata.updatedAt ?? "",
        content: lines.slice(1).join("\n").trim()
      };
    } catch {
      // Fall through to treating the whole file as user-editable content.
    }
  }

  return {
    sessionId,
    upToSequenceNo: 0,
    updatedAt: "",
    content: raw.trim()
  };
}

export class SessionMemoryStore {
  constructor(private readonly options: SessionMemoryStoreOptions) {}

  readMemory(workspaceRef: string, sessionId: string): SessionMemorySnapshot | null {
    const memoryPath = this.options.storageLayout.getSessionMemoryPath(workspaceRef, sessionId);
    if (!fs.existsSync(memoryPath)) {
      return null;
    }

    const raw = fs.readFileSync(memoryPath, "utf8");
    const parsed = parseMemoryFile(raw, sessionId);
    return parsed.content ? parsed : null;
  }

  truncateMemory(workspaceRef: string, sessionId: string, upToSequenceNo: number): void {
    const existing = this.readMemory(workspaceRef, sessionId);
    if (!existing) {
      return;
    }
    if (upToSequenceNo === 0 || existing.upToSequenceNo > upToSequenceNo) {
      const memoryPath = this.options.storageLayout.getSessionMemoryPath(workspaceRef, sessionId);
      if (fs.existsSync(memoryPath)) {
        fs.unlinkSync(memoryPath);
      }
    }
  }

  writeMemory(
    workspaceRef: string,
    input: {
      sessionId: string;
      upToSequenceNo: number;
      content: string;
      updatedAt?: string;
    }
  ): SessionMemorySnapshot {
    const snapshot: SessionMemorySnapshot = {
      sessionId: input.sessionId,
      upToSequenceNo: input.upToSequenceNo,
      content: input.content.trim(),
      updatedAt: input.updatedAt ?? this.options.nowIso()
    };
    const memoryPath = this.options.storageLayout.getSessionMemoryPath(workspaceRef, input.sessionId);
    this.options.storageLayout.ensureDir(memoryPath);

    const tempPath = `${memoryPath}.tmp`;
    fs.writeFileSync(
      tempPath,
      `${buildMarker(snapshot)}\n${snapshot.content}\n`,
      "utf8"
    );
    fs.renameSync(tempPath, memoryPath);
    return snapshot;
  }
}
