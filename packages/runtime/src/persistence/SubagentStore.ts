import fs from "node:fs";
import { writeJsonAtomic } from "./taskStoreUtils.ts";
import { StorageLayout } from "./storageLayout.ts";

export type SubagentMetadata = {
  agentType: string;
  description?: string;
  worktreePath?: string;
};

type SubagentStoreOptions = {
  storageLayout: StorageLayout;
};

export class SubagentStore {
  constructor(private readonly options: SubagentStoreOptions) {}

  writeMetadata(
    rootPath: string,
    parentSessionId: string,
    agentId: string,
    metadata: SubagentMetadata
  ): void {
    const metadataPath = this.options.storageLayout.getSubagentMetaPath(
      rootPath,
      parentSessionId,
      agentId
    );
    this.options.storageLayout.ensureDir(metadataPath);
    writeJsonAtomic(metadataPath, metadata);
  }

  readMetadata(
    rootPath: string,
    parentSessionId: string,
    agentId: string
  ): SubagentMetadata | null {
    const metadataPath = this.options.storageLayout.getSubagentMetaPath(
      rootPath,
      parentSessionId,
      agentId
    );
    if (!fs.existsSync(metadataPath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(metadataPath, "utf8")) as SubagentMetadata;
  }
}
