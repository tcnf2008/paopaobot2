import type {
  ActiveSkillSnapshot,
  SkillLoadLevel,
  SkillSectionName,
  SkillTriggerMode
} from "@paopao/shared";
import type { SkillUsageReader, SkillUsageRecord, SkillUsageStoreOptions } from "./types.ts";

export class SkillUsageStore implements SkillUsageReader {
  private readonly nowIso: () => string;

  private readonly records = new Map<string, SkillUsageRecord[]>();

  constructor(options: SkillUsageStoreOptions = {}) {
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  listActiveForSession(sessionId: string): ActiveSkillSnapshot[] {
    return (this.records.get(sessionId) ?? [])
      .filter((record) => record.deactivatedAt === null)
      .map(({ deactivatedAt: _deactivatedAt, ...activeRecord }) => activeRecord);
  }

  activate(input: {
    skillId: string;
    workspaceId: string;
    sessionId: string;
    triggerMode: SkillTriggerMode;
    selectionReasons: string[];
  }): ActiveSkillSnapshot {
    const now = this.nowIso();
    const current = this.records.get(input.sessionId) ?? [];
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

    this.records.set(input.sessionId, [...current, nextRecord]);
    const { deactivatedAt: _deactivatedAt, ...activeRecord } = nextRecord;
    return activeRecord;
  }

  recordLoad(input: {
    sessionId: string;
    skillId: string;
    loadLevel: SkillLoadLevel;
    loadedSections?: SkillSectionName[];
    loadedResourcePaths?: string[];
  }): ActiveSkillSnapshot | null {
    const current = this.records.get(input.sessionId) ?? [];
    const existingIndex = current.findIndex(
      (record) => record.skillId === input.skillId && record.deactivatedAt === null
    );

    if (existingIndex === -1) {
      return null;
    }

    const updatedRecord: SkillUsageRecord = {
      ...current[existingIndex]!,
      loadLevel: input.loadLevel,
      loadedSections: input.loadedSections ?? current[existingIndex]!.loadedSections,
      loadedResourcePaths: input.loadedResourcePaths ?? current[existingIndex]!.loadedResourcePaths,
      lastLoadedAt: this.nowIso()
    };
    const nextRecords = current.map((record, index) => (index === existingIndex ? updatedRecord : record));
    this.records.set(input.sessionId, nextRecords);

    const { deactivatedAt: _deactivatedAt, ...activeRecord } = updatedRecord;
    return activeRecord;
  }

  deactivate(sessionId: string, skillId: string): void {
    const current = this.records.get(sessionId) ?? [];
    const nextRecords = current.map((record) =>
      record.skillId === skillId && record.deactivatedAt === null
        ? {
            ...record,
            deactivatedAt: this.nowIso()
          }
        : record
    );
    this.records.set(sessionId, nextRecords);
  }

  clearSession(sessionId: string): void {
    this.records.delete(sessionId);
  }
}
