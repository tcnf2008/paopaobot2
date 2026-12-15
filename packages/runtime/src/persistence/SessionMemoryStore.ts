import crypto from "node:crypto";
import fs from "node:fs";
import { StorageLayout } from "./storageLayout.ts";

const SESSION_MEMORY_MARKER = "paopao-session-memory";
const MAX_SESSION_MEMORY_CHARS = 32_000;

export type SessionMemorySnapshot = {
  sessionId: string;
  upToSequenceNo: number;
  content: string;
  updatedAt: string;
  source?: "llm" | "fallback";
};

type SessionMemoryStoreOptions = {
  nowIso: () => string;
  storageLayout: StorageLayout;
};

function buildMarker(
  snapshot: Pick<SessionMemorySnapshot, "sessionId" | "upToSequenceNo" | "updatedAt" | "source">
): string {
  const safeJson = JSON.stringify(snapshot).replace(/-->/g, "--\\u003e");
  return `<!-- ${SESSION_MEMORY_MARKER}: ${safeJson} -->`;
}

function parseMemoryFile(raw: string, sessionId: string): SessionMemorySnapshot {
  const lines = raw.split("\n");
  const firstLine = lines[0]?.trim() ?? "";
  const markerPrefix = `<!-- ${SESSION_MEMORY_MARKER}:`;
  if (firstLine.startsWith(markerPrefix) && firstLine.endsWith("-->")) {
    const jsonText = firstLine.slice(markerPrefix.length, -3).trim();
    try {
      const metadata = JSON.parse(jsonText) as {
        sessionId?: unknown;
        upToSequenceNo?: unknown;
        updatedAt?: unknown;
        source?: unknown;
      };
      const parsedSeq =
        typeof metadata.upToSequenceNo === "number" && Number.isFinite(metadata.upToSequenceNo)
          ? metadata.upToSequenceNo
          : 0;
      const parsedSource =
        metadata.source === "llm" || metadata.source === "fallback" ? metadata.source : undefined;
      return {
        sessionId: typeof metadata.sessionId === "string" && metadata.sessionId ? metadata.sessionId : sessionId,
        upToSequenceNo: parsedSeq,
        updatedAt: typeof metadata.updatedAt === "string" ? metadata.updatedAt : "",
        ...(parsedSource ? { source: parsedSource } : {}),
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
    let raw: string;
    try {
      raw = fs.readFileSync(memoryPath, "utf8");
    } catch {
      return null;
    }

    const parsed = parseMemoryFile(raw, sessionId);
    if (!parsed.content) {
      return null;
    }
    if (parsed.content.length > MAX_SESSION_MEMORY_CHARS) {
      return {
        ...parsed,
        content: parsed.content.slice(0, MAX_SESSION_MEMORY_CHARS).trim()
      };
    }
    return parsed;
  }

  truncateMemory(workspaceRef: string, sessionId: string, upToSequenceNo: number): void {
    const existing = this.readMemory(workspaceRef, sessionId);
    if (!existing) {
      return;
    }
    if (upToSequenceNo === 0 || existing.upToSequenceNo > upToSequenceNo) {
      const memoryPath = this.options.storageLayout.getSessionMemoryPath(workspaceRef, sessionId);
      fs.rmSync(memoryPath, { force: true });
    }
  }

  writeMemory(
    workspaceRef: string,
    input: {
      sessionId: string;
      upToSequenceNo: number;
      content: string;
      updatedAt?: string;
      source?: "llm" | "fallback";
    }
  ): SessionMemorySnapshot {
    const trimmedContent = input.content.trim();
    const boundedContent =
      trimmedContent.length > MAX_SESSION_MEMORY_CHARS
        ? trimmedContent.slice(0, MAX_SESSION_MEMORY_CHARS).trim()
        : trimmedContent;
    const snapshot: SessionMemorySnapshot = {
      sessionId: input.sessionId,
      upToSequenceNo: input.upToSequenceNo,
      content: boundedContent,
      updatedAt: input.updatedAt ?? this.options.nowIso(),
      ...(input.source ? { source: input.source } : {})
    };
    const memoryPath = this.options.storageLayout.getSessionMemoryPath(workspaceRef, input.sessionId);
    this.options.storageLayout.ensureDir(memoryPath);

    // 使用进程与随机后缀临时文件，避免并发写入同一 session-memory.md 互相覆盖或触发 ENOENT
    const tempPath = `${memoryPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(
        tempPath,
        `${buildMarker({
          sessionId: snapshot.sessionId,
          upToSequenceNo: snapshot.upToSequenceNo,
          updatedAt: snapshot.updatedAt,
          ...(snapshot.source ? { source: snapshot.source } : {})
        })}\n${snapshot.content}\n`,
        "utf8"
      );
      fs.renameSync(tempPath, memoryPath);
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      throw error;
    }
    return snapshot;
  }
}
