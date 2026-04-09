import type { SkillIndexRecord, SkillIndexSnapshot } from "./types.ts";

function createEmptySnapshot(): SkillIndexSnapshot {
  return {
    version: 1,
    records: []
  };
}

export class SkillIndexStore {
  private snapshot: SkillIndexSnapshot;

  constructor(initialSnapshot?: SkillIndexSnapshot) {
    this.snapshot = initialSnapshot ?? createEmptySnapshot();
  }

  read(): SkillIndexSnapshot {
    return {
      version: this.snapshot.version,
      records: [...this.snapshot.records]
    };
  }

  replace(records: SkillIndexRecord[]): SkillIndexSnapshot {
    this.snapshot = {
      version: 1,
      records: [...records]
    };
    return this.read();
  }

  upsert(record: SkillIndexRecord): SkillIndexSnapshot {
    const existingIndex = this.snapshot.records.findIndex((item) => item.skill.id === record.skill.id);
    if (existingIndex === -1) {
      this.snapshot = {
        ...this.snapshot,
        records: [...this.snapshot.records, record]
      };
      return this.read();
    }

    const nextRecords = this.snapshot.records.map((item, index) => (index === existingIndex ? record : item));
    this.snapshot = {
      ...this.snapshot,
      records: nextRecords
    };
    return this.read();
  }

  delete(skillId: string): SkillIndexSnapshot {
    this.snapshot = {
      ...this.snapshot,
      records: this.snapshot.records.filter((item) => item.skill.id !== skillId)
    };
    return this.read();
  }
}
