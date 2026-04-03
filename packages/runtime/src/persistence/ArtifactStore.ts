import fs from "node:fs";
import path from "node:path";
import type { ArtifactKind } from "@paopao/shared";
import type { PersistedToolResultRef } from "../tooling/types.ts";

type ArtifactStoreOptions = {
  dataRoot: string;
  createId: (prefix: string) => string;
  workspaceIdFromRoot: (rootPath: string) => string;
};

function extensionForMimeType(mimeType: string): string {
  switch (mimeType) {
    case "application/json":
      return "json";
    case "text/html":
      return "html";
    case "text/markdown":
      return "md";
    default:
      return "txt";
  }
}

export class ArtifactStore {
  constructor(private readonly options: ArtifactStoreOptions) {}

  private getWorkspaceDir(rootPath: string): string {
    return path.join(
      this.options.dataRoot,
      "workspaces",
      this.options.workspaceIdFromRoot(rootPath)
    );
  }

  private getArtifactDir(rootPath: string, sessionId: string): string {
    return path.join(this.getWorkspaceDir(rootPath), "artifacts", sessionId);
  }

  persistArtifact(input: {
    rootPath: string;
    sessionId: string;
    mimeType: string;
    artifactKind: ArtifactKind;
    rawOutputText: string;
    preview: string;
  }): PersistedToolResultRef & { artifactKind: ArtifactKind } {
    const artifactId = this.options.createId("artifact");
    const dir = this.getArtifactDir(input.rootPath, input.sessionId);
    const ext = extensionForMimeType(input.mimeType);
    fs.mkdirSync(dir, { recursive: true });

    const filePath = path.join(dir, `${artifactId}.${ext}`);
    fs.writeFileSync(filePath, input.rawOutputText, "utf8");

    return {
      artifactId,
      storageUri: filePath,
      sizeBytes: Buffer.byteLength(input.rawOutputText, "utf8"),
      preview: input.preview,
      previewSizeBytes: Buffer.byteLength(input.preview, "utf8"),
      artifactKind: input.artifactKind
    };
  }
}
