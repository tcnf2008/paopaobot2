import fs from "node:fs";
import type {
  ActiveSkillSnapshot,
  SkillLoadLevel,
  SkillSectionName,
  SkillTriggerMode
} from "@paopao/shared";
import type { SkillUsageReader, SkillUsageRecord, SkillUsageStoreOptions } from "./types.ts";

type SessionSkillUsageSnapshot = {
  version: 1;
  records: SkillUsageRecord[];
};

function createEmptySnapshot(): SessionSkillUsageSnapshot {
  return {
    version: 1,
    records: []
  };
}

export class SkillUsageStore implements SkillUsageReader {
  private readonly nowIso: () => string;

  private readonly cache = new Map<string, SessionSkillUsageSnapshot>();

  constructor(private readonly options: SkillUsageStoreOptions) {
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  private getCacheKey(rootPath: string, sessionId: string): string {
    return `${this.options.storageLayout.resolveWorkspaceId(rootPath)}::${sessionId}`;
  }

  private readSnapshot(rootPath: string, sessionId: string): SessionSkillUsageSnapshot {
    const cacheKey = this.getCacheKey(rootPath, sessionId);
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const usagePath = this.options.storageLayout.getSessionSkillsPath(rootPath, sessionId);
    let snapshot = createEmptySnapshot();
    if (fs.existsSync(usagePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(usagePath, "utf8")) as SessionSkillUsageSnapshot;
        if (parsed.version === 1 && Array.isArray(parsed.records)) {
          snapshot = parsed;
        }
      } catch {
        snapshot = createEmptySnapshot();
      }
    }

    this.cache.set(cacheKey, snapshot);
    return snapshot;
  }

  private persist(rootPath: string, sessionId: string, snapshot: SessionSkillUsageSnapshot): void {
    const usagePath = this.options.storageLayout.getSessionSkillsPath(rootPath, sessionId);
    this.options.storageLayout.ensureDir(usagePath);
    fs.writeFileSync(usagePath, JSON.stringify(snapshot, null, 2));
    this.cache.set(this.getCacheKey(rootPath, sessionId), snapshot);
  }

  listActiveForSession(rootPath: string, sessionId: string): ActiveSkillSnapshot[] {
    return this.readSnapshot(rootPath, sessionId).records
      .filter((record) => record.deactivatedAt === null)
      .map(({ deactivatedAt: _deactivatedAt, ...activeRecord }) => activeRecord);
  }

  listAllForSession(rootPath: string, sessionId: string): SkillUsageRecord[] {
    return this.readSnapshot(rootPath, sessionId).records;
  }

  activate(input: {
    rootPath: string;
    skillId: string;
    workspaceId: string;
    sessionId: string;
    triggerMode: SkillTriggerMode;
    selectionReasons: string[];
  }): ActiveSkillSnapshot {
    const current = this.readSnapshot(input.rootPath, input.sessionId);
    const existing = current.records.find(
      (record) => record.skillId === input.skillId && record.deactivatedAt === null
    );
    if (existing) {
      const { deactivatedAt: _deactivatedAt, ...activeRecord } = existing;
      return activeRecord;
    }

    const now = this.nowIso();
    const nextRecord: SkillUsageRecord = {
      skillId: input.skillId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      triggerMode: input.triggerMode,
      loadLevel: "metadata",
      selectionReasons: [...input.selectionReasons],
      loadedSections: [],
      loadedResourcePaths: [],
      activatedAt: now,
      lastLoadedAt: now,
      deactivatedAt: null
    };

    const snapshot: SessionSkillUsageSnapshot = {
      ...current,
      records: [...current.records, nextRecord]
    };
    this.persist(input.rootPath, input.sessionId, snapshot);
    const { deactivatedAt: _deactivatedAt, ...activeRecord } = nextRecord;
    return activeRecord;
  }

  recordLoad(input: {
    rootPath: string;
    sessionId: string;
    skillId: string;
    loadLevel: SkillLoadLevel;
    loadedSections?: SkillSectionName[];
    loadedResourcePaths?: string[];
  }): ActiveSkillSnapshot | null {
    const current = this.readSnapshot(input.rootPath, input.sessionId);
    const existingIndex = current.records.findIndex(
      (record) => record.skillId === input.skillId && record.deactivatedAt === null
    );

    if (existingIndex === -1) {
      return null;
    }

    const updatedRecord: SkillUsageRecord = {
      ...current.records[existingIndex]!,
      loadLevel: input.loadLevel,
      loadedSections: input.loadedSections ?? current.records[existingIndex]!.loadedSections,
      loadedResourcePaths: input.loadedResourcePaths ?? current.records[existingIndex]!.loadedResourcePaths,
      lastLoadedAt: this.nowIso()
    };
    const snapshot: SessionSkillUsageSnapshot = {
      ...current,
      records: current.records.map((record, index) => (index === existingIndex ? updatedRecord : record))
    };
    this.persist(input.rootPath, input.sessionId, snapshot);
    const { deactivatedAt: _deactivatedAt, ...activeRecord } = updatedRecord;
    return activeRecord;
  }

  deactivate(rootPath: string, sessionId: string, skillId: string): void {
    const current = this.readSnapshot(rootPath, sessionId);
    const snapshot: SessionSkillUsageSnapshot = {
      ...current,
      records: current.records.map((record) =>
        record.skillId === skillId && record.deactivatedAt === null
          ? {
              ...record,
              deactivatedAt: this.nowIso()
            }
          : record
      )
    };
    this.persist(rootPath, sessionId, snapshot);
  }

  clearSession(rootPath: string, sessionId: string): void {
    this.persist(rootPath, sessionId, createEmptySnapshot());
  }

  getLastUsedAt(rootPath: string, skillId: string): string | null {
    const projectDir = this.options.storageLayout.getProjectDir(rootPath);
    if (!fs.existsSync(projectDir)) {
      return null;
    }

    let lastUsedAt: string | null = null;
    for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const snapshot = this.readSnapshot(rootPath, entry.name);
      for (const record of snapshot.records) {
        if (record.skillId !== skillId) {
          continue;
        }
        if (!lastUsedAt || record.lastLoadedAt > lastUsedAt) {
          lastUsedAt = record.lastLoadedAt;
        }
      }
    }

    return lastUsedAt;
  }
}
