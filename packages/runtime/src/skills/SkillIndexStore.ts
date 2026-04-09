import fs from "node:fs";
import path from "node:path";
import type { SkillIndexRecord, SkillIndexSnapshot } from "./types.ts";

function createEmptySnapshot(): SkillIndexSnapshot {
  return {
    version: 1,
    records: []
  };
}

export class SkillIndexStore {
  private snapshot: SkillIndexSnapshot;

  constructor(private readonly path?: string, initialSnapshot?: SkillIndexSnapshot) {
    this.snapshot = initialSnapshot ?? this.readFromDisk() ?? createEmptySnapshot();
  }

  private readFromDisk(): SkillIndexSnapshot | null {
    if (!this.path || !fs.existsSync(this.path)) {
      return null;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.path, "utf8")) as SkillIndexSnapshot;
      if (parsed.version === 1 && Array.isArray(parsed.records)) {
        return parsed;
      }
    } catch {
      return null;
    }

    return null;
  }

  private persist(): void {
    if (!this.path) {
      return;
    }

    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    fs.writeFileSync(this.path, JSON.stringify(this.snapshot, null, 2));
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
    this.persist();
    return this.read();
  }

  upsert(record: SkillIndexRecord): SkillIndexSnapshot {
    const existingIndex = this.snapshot.records.findIndex((item) => item.skill.id === record.skill.id);
    if (existingIndex === -1) {
      this.snapshot = {
        ...this.snapshot,
        records: [...this.snapshot.records, record]
      };
      this.persist();
      return this.read();
    }

    const nextRecords = this.snapshot.records.map((item, index) => (index === existingIndex ? record : item));
    this.snapshot = {
      ...this.snapshot,
      records: nextRecords
    };
    this.persist();
    return this.read();
  }

  delete(skillId: string): SkillIndexSnapshot {
    this.snapshot = {
      ...this.snapshot,
      records: this.snapshot.records.filter((item) => item.skill.id !== skillId)
    };
    this.persist();
    return this.read();
  }
}
