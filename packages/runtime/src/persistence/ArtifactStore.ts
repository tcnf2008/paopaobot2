import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ArtifactSnapshot } from "@paopao/shared";

type ArtifactStoreOptions = {
  db: DatabaseSync;
  dataRoot: string;
  createId: (prefix: string) => string;
  nowIso: () => string;
};

export class ArtifactStore {
  constructor(private readonly options: ArtifactStoreOptions) {}

  createArtifact(input: {
    workspaceId: string;
    taskId: string;
    taskRunId: string;
    kind: ArtifactSnapshot["kind"];
    title: string;
    storageUri: string;
    mimeType: string;
    sizeBytes: number;
    metadataJson: string;
  }): ArtifactSnapshot {
    const artifactId = this.options.createId("art");
    const now = this.options.nowIso();

    this.options.db
      .prepare(
        `
          INSERT INTO artifacts (
            id,
            workspace_id,
            task_id,
            task_run_id,
            kind,
            title,
            storage_uri,
            mime_type,
            size_bytes,
            metadata_json,
            created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .run(
        artifactId,
        input.workspaceId,
        input.taskId,
        input.taskRunId,
        input.kind,
        input.title,
        input.storageUri,
        input.mimeType,
        input.sizeBytes,
        input.metadataJson,
        now
      );

    return {
      id: artifactId,
      taskId: input.taskId,
      taskRunId: input.taskRunId,
      kind: input.kind,
      title: input.title,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      createdAt: now
    };
  }

  persistToolResultFile(input: {
    toolUseId: string;
    outputText: string;
    mimeType: string;
  }): { storageUri: string; sizeBytes: number } {
    const extension = input.mimeType === "application/json" ? "json" : "txt";
    const tmpPath = path.join(this.options.dataRoot, "tmp", `${input.toolUseId}.${extension}.tmp`);
    const finalPath = path.join(this.options.dataRoot, "tool-results", `${input.toolUseId}.${extension}`);

    fs.writeFileSync(tmpPath, input.outputText, "utf8");
    fs.renameSync(tmpPath, finalPath);

    return {
      storageUri: finalPath,
      sizeBytes: Buffer.byteLength(input.outputText, "utf8")
    };
  }
}
