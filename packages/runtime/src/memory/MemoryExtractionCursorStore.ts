import fs from "node:fs";
import type { MemoryLocation } from "./types.ts";
import { StorageLayout } from "../persistence/storageLayout.ts";

type MemoryExtractionCursorStoreOptions = {
  storageLayout: StorageLayout;
};

function getLocationKey(location: MemoryLocation): string {
  return location.scope === "agent" ? `agent:${location.agentType ?? "unknown"}` : location.scope;
}

export class MemoryExtractionCursorStore {
  constructor(private readonly options: MemoryExtractionCursorStoreOptions) {}

  getCursor(rootPath: string, sessionId: string, location: MemoryLocation): number {
    const key = getLocationKey(location);
    const state = this.readState(rootPath, sessionId);
    const value = state[key];
    return Number.isInteger(value) && value > 0 ? value : 0;
  }

  setCursor(
    rootPath: string,
    sessionId: string,
    location: MemoryLocation,
    sequenceNo: number
  ): void {
    const normalizedSequenceNo = Number.isInteger(sequenceNo) && sequenceNo > 0 ? sequenceNo : 0;
    const key = getLocationKey(location);
    const state = this.readState(rootPath, sessionId);
    if ((state[key] ?? 0) >= normalizedSequenceNo) {
      return;
    }
    state[key] = normalizedSequenceNo;
    const cursorPath = this.options.storageLayout.getSessionMemoryExtractionCursorPath(rootPath, sessionId);
    this.options.storageLayout.ensureDir(cursorPath);
    fs.writeFileSync(`${cursorPath}.tmp`, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(`${cursorPath}.tmp`, cursorPath);
  }

  private readState(rootPath: string, sessionId: string): Record<string, number> {
    const cursorPath = this.options.storageLayout.getSessionMemoryExtractionCursorPath(rootPath, sessionId);
    if (!fs.existsSync(cursorPath)) {
      return {};
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(cursorPath, "utf8")) as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(parsed).filter(([, value]) => Number.isInteger(value) && (value as number) >= 0)
      ) as Record<string, number>;
    } catch {
      return {};
    }
  }
}
