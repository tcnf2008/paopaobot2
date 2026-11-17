import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function sanitizeProjectPath(rootPath: string): string {
  return path
    .resolve(rootPath)
    .replace(/[\\/]+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^-+/, "");
}

export type StorageLayoutOptions = {
  dataRoot: string;
  skillsRoot?: string;
  workspaceIdFromRoot?: (rootPath: string) => string;
};

export type SessionLocator = {
  sessionId: string;
  kind: "primary" | "sidechain";
  parentSessionId: string | null;
};

export class StorageLayout {
  constructor(private readonly options: StorageLayoutOptions) {}

  /**
   * 将输入的 workspaceRef (可能是 workspaceId，也可能是物理路径 rootPath) 解析为标准 workspaceId
   */
  resolveWorkspaceId(workspaceRef: string): string {
    if (!workspaceRef) {
      return "default_workspace";
    }
    // 若包含路径分隔符，说明传入了物理路径，转为稳定 ID
    if (workspaceRef.includes("/") || workspaceRef.includes("\\")) {
      if (this.options.workspaceIdFromRoot) {
        return this.options.workspaceIdFromRoot(workspaceRef);
      }
      return sanitizeProjectPath(workspaceRef);
    }
    return workspaceRef;
  }

  private listProjectDirEntries(workspaceRef: string): fs.Dirent[] {
    const projectDir = this.getProjectDir(workspaceRef);
    if (!fs.existsSync(projectDir)) {
      return [];
    }

    return fs.readdirSync(projectDir, { withFileTypes: true });
  }

  getWorkspacesDir(): string {
    return path.join(this.options.dataRoot, "workspaces");
  }

  getWorkspaceDir(workspaceRef: string): string {
    return path.join(this.getWorkspacesDir(), this.resolveWorkspaceId(workspaceRef));
  }

  getProjectDir(workspaceRef: string): string {
    // 方案 B：统一将 projectDir 指向 workspaces/<workspaceId>
    return this.getWorkspaceDir(workspaceRef);
  }

  getProjectsDir(): string {
    return this.getWorkspacesDir();
  }

  getAppSettingsPath(): string {
    return path.join(this.options.dataRoot, "app-settings.json");
  }

  getWorkspaceRegistryPath(): string {
    return path.join(this.options.dataRoot, "workspace-registry.json");
  }

  getAutomationsDir(): string {
    return path.join(this.options.dataRoot, "automations");
  }

  getAutomationPath(automationId: string): string {
    return path.join(this.getAutomationsDir(), `${automationId}.json`);
  }

  getAutomationRunsDir(automationId: string): string {
    return path.join(this.getAutomationsDir(), automationId, "runs");
  }

  getAutomationRunPath(automationId: string, runId: string): string {
    return path.join(this.getAutomationRunsDir(automationId), `${runId}.json`);
  }

  getSkillsDir(): string {
    return this.options.skillsRoot ?? path.join(this.options.dataRoot, "skills");
  }

  getSkillIndexPath(): string {
    return path.join(this.getSkillsDir(), "skill-index.json");
  }

  getLegacyWorkspaceSkillsDir(workspaceRef: string): string {
    return path.join(this.getWorkspaceDir(workspaceRef), "skills");
  }

  getWorkspaceRuntimeDir(workspaceRef: string): string {
    return path.join(this.getWorkspaceDir(workspaceRef), ".paopao");
  }

  getWorkspaceSessionsDir(workspaceRef: string): string {
    return path.join(this.getWorkspaceDir(workspaceRef), "sessions");
  }

  getWorkspaceSessionDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getWorkspaceSessionsDir(workspaceRef), sessionId);
  }

  getSessionOutputDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionTempDir(workspaceRef, sessionId), "outputs");
  }

  getWorkspaceTempDir(workspaceRef: string): string {
    return path.join(
      os.tmpdir(),
      "paopao",
      "workspaces",
      this.resolveWorkspaceId(workspaceRef)
    );
  }

  getSessionTempDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getWorkspaceTempDir(workspaceRef), "sessions", sessionId);
  }

  getSessionScratchDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionTempDir(workspaceRef, sessionId), "scratchpad");
  }

  getSessionSkillsPath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "other", "skills", "usage.json");
  }

  getLegacyWorkspaceDir(workspaceRef: string): string {
    return path.join(this.getLegacyWorkspacesDir(), this.resolveWorkspaceId(workspaceRef));
  }

  getLegacyWorkspacesDir(): string {
    return path.join(this.options.dataRoot, "workspaces");
  }

  getWorkspaceStatePath(workspaceRef: string): string {
    return path.join(this.getWorkspaceDir(workspaceRef), "workspace.json");
  }

  getLegacyWorkspaceStatePath(workspaceRef: string): string {
    return path.join(this.getLegacyWorkspaceDir(workspaceRef), "workspace.json");
  }

  getSessionDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getWorkspaceDir(workspaceRef), sessionId);
  }

  getSessionStatePath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "other", "session.json");
  }

  getLegacySessionStatePath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getLegacyWorkspaceDir(workspaceRef), "sessions", `${sessionId}.json`);
  }

  getMainTranscriptPath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getWorkspaceDir(workspaceRef), `${sessionId}-session.jsonl`);
  }

  getLegacyTranscriptPath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getLegacyWorkspaceDir(workspaceRef), "transcripts", `${sessionId}.jsonl`);
  }

  getSubagentTranscriptPath(workspaceRef: string, parentSessionId: string, agentId: string): string {
    return path.join(
      this.getSessionDir(workspaceRef, parentSessionId),
      "subagents",
      `agent-${agentId}.jsonl`
    );
  }

  getSubagentMetaPath(workspaceRef: string, parentSessionId: string, agentId: string): string {
    return this.getSubagentTranscriptPath(workspaceRef, parentSessionId, agentId).replace(/\.jsonl$/, ".meta.json");
  }

  getToolResultsDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "tool-results");
  }

  getSessionAttachmentsDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "attachments");
  }

  getSessionAttachmentsFilesDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionAttachmentsDir(workspaceRef, sessionId), "files");
  }

  getSessionAttachmentsMetaDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionAttachmentsDir(workspaceRef, sessionId), "meta");
  }

  getSessionAttachmentFilePath(
    workspaceRef: string,
    sessionId: string,
    assetId: string,
    fileName: string
  ): string {
    return path.join(this.getSessionAttachmentsFilesDir(workspaceRef, sessionId), `${assetId}-${fileName}`);
  }

  getSessionAttachmentMetaPath(workspaceRef: string, sessionId: string, assetId: string): string {
    return path.join(this.getSessionAttachmentsMetaDir(workspaceRef, sessionId), `${assetId}.json`);
  }

  getCompactionPath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "other", "compaction.json");
  }

  getSessionMemoryPath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "other", "session-memory.md");
  }

  getSessionMemoryExtractionCursorPath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "other", "memory-extraction-cursors.json");
  }

  getSessionBrowserStatePath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "other", "browser", "session.json");
  }

  getSessionBrowserScreenshotsDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "browser-screenshots");
  }

  getMemoryDir(workspaceRef: string): string {
    return path.join(this.getWorkspaceDir(workspaceRef), "memory");
  }

  getMemoryIndexPath(workspaceRef: string): string {
    return path.join(this.getMemoryDir(workspaceRef), "MEMORY.md");
  }

  getProjectMemorySchemaPath(workspaceRef: string): string {
    return path.join(this.getMemoryDir(workspaceRef), ".memory-schema.json");
  }

  getMemoryTopicPath(workspaceRef: string, slug: string): string {
    return path.join(this.getMemoryDir(workspaceRef), `${slug}.md`);
  }

  getAgentMemoryDir(workspaceRef: string, agentType: string): string {
    return path.join(this.options.dataRoot, "memory", "agent", agentType);
  }

  getAgentMemoryIndexPath(workspaceRef: string, agentType: string): string {
    return path.join(this.getAgentMemoryDir(workspaceRef, agentType), "MEMORY.md");
  }

  getAgentMemoryTopicPath(workspaceRef: string, agentType: string, slug: string): string {
    return path.join(this.getAgentMemoryDir(workspaceRef, agentType), `${slug}.md`);
  }

  getGlobalMemoryDir(): string {
    return path.join(this.options.dataRoot, "memory", "global");
  }

  getGlobalMemoryIndexPath(): string {
    return path.join(this.getGlobalMemoryDir(), "MEMORY.md");
  }

  getGlobalMemoryTopicPath(slug: string): string {
    return path.join(this.getGlobalMemoryDir(), `${slug}.md`);
  }

  getLegacyCompactionPath(workspaceRef: string, sessionId: string): string {
    return path.join(this.getLegacyWorkspaceDir(workspaceRef), "compactions", `${sessionId}.json`);
  }

  getTasksDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "other", "tasks");
  }

  getTaskPath(workspaceRef: string, sessionId: string, taskId: string): string {
    return path.join(this.getTasksDir(workspaceRef, sessionId), `${taskId}.json`);
  }

  getLegacyTasksDir(workspaceRef: string): string {
    return path.join(this.getLegacyWorkspaceDir(workspaceRef), "tasks");
  }

  getLegacyTaskPath(workspaceRef: string, taskId: string): string {
    return path.join(this.getLegacyTasksDir(workspaceRef), `${taskId}.json`);
  }

  getRemoteAgentsDir(workspaceRef: string, sessionId: string): string {
    return path.join(this.getSessionDir(workspaceRef, sessionId), "remote-agents");
  }

  getRemoteAgentMetaPath(workspaceRef: string, sessionId: string, taskId: string): string {
    return path.join(this.getRemoteAgentsDir(workspaceRef, sessionId), `remote-agent-${taskId}.meta.json`);
  }

  ensureDir(filePath: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  resolveSessionStatePath(workspaceRef: string, sessionId: string): string | null {
    const preferred = this.getSessionStatePath(workspaceRef, sessionId);
    if (fs.existsSync(preferred)) {
      return preferred;
    }

    const legacy = this.getLegacySessionStatePath(workspaceRef, sessionId);
    if (fs.existsSync(legacy)) {
      return legacy;
    }

    return null;
  }

  resolveWorkspaceStatePath(workspaceRef: string): string | null {
    const preferred = this.getWorkspaceStatePath(workspaceRef);
    if (fs.existsSync(preferred)) {
      return preferred;
    }
    const legacy = this.getLegacyWorkspaceStatePath(workspaceRef);
    if (fs.existsSync(legacy)) {
      return legacy;
    }
    return null;
  }

  resolveTaskPath(workspaceRef: string, sessionId: string, taskId: string): string | null {
    const preferred = this.getTaskPath(workspaceRef, sessionId, taskId);
    if (fs.existsSync(preferred)) {
      return preferred;
    }
    const legacy = this.getLegacyTaskPath(workspaceRef, taskId);
    if (fs.existsSync(legacy)) {
      return legacy;
    }
    return null;
  }

  resolveCompactionPath(workspaceRef: string, sessionId: string): string | null {
    const preferred = this.getCompactionPath(workspaceRef, sessionId);
    if (fs.existsSync(preferred)) {
      return preferred;
    }
    const legacy = this.getLegacyCompactionPath(workspaceRef, sessionId);
    if (fs.existsSync(legacy)) {
      return legacy;
    }
    return null;
  }

  resolveTranscriptPath(workspaceRef: string, locator: SessionLocator): string | null {
    const primaryPath = this.getMainTranscriptPath(workspaceRef, locator.sessionId);
    if (fs.existsSync(primaryPath)) {
      return primaryPath;
    }

    if (locator.kind === "sidechain" && locator.parentSessionId) {
      const sidechainPath = this.getSubagentTranscriptPath(
        workspaceRef,
        locator.parentSessionId,
        locator.sessionId
      );
      if (fs.existsSync(sidechainPath)) {
        return sidechainPath;
      }
    }

    const legacy = this.getLegacyTranscriptPath(workspaceRef, locator.sessionId);
    if (fs.existsSync(legacy)) {
      return legacy;
    }

    return null;
  }

  findTranscriptLocator(workspaceRef: string, sessionId: string): SessionLocator | null {
    const mainTranscriptPath = this.getMainTranscriptPath(workspaceRef, sessionId);
    if (fs.existsSync(mainTranscriptPath)) {
      return {
        sessionId,
        kind: "primary",
        parentSessionId: null
      };
    }

    for (const entry of this.listProjectDirEntries(workspaceRef)) {
      if (!entry.isDirectory()) {
        continue;
      }

      const sidechainPath = this.getSubagentTranscriptPath(workspaceRef, entry.name, sessionId);
      if (fs.existsSync(sidechainPath)) {
        return {
          sessionId,
          kind: "sidechain",
          parentSessionId: entry.name
        };
      }
    }

    const legacyTranscriptPath = this.getLegacyTranscriptPath(workspaceRef, sessionId);
    if (fs.existsSync(legacyTranscriptPath)) {
      return {
        sessionId,
        kind: "primary",
        parentSessionId: null
      };
    }

    return null;
  }

  listTranscriptLocators(workspaceRef: string): SessionLocator[] {
    const locators = new Map<string, SessionLocator>();
    for (const entry of this.listProjectDirEntries(workspaceRef)) {
      if (entry.isFile() && entry.name.endsWith("-session.jsonl")) {
        const sessionId = entry.name.replace(/-session\.jsonl$/, "");
        locators.set(sessionId, {
          sessionId,
          kind: "primary",
          parentSessionId: null
        });
        continue;
      }

      if (!entry.isDirectory()) {
        continue;
      }

      const subagentsDir = path.join(this.getProjectDir(workspaceRef), entry.name, "subagents");
      if (!fs.existsSync(subagentsDir)) {
        continue;
      }

      for (const subagentEntry of fs.readdirSync(subagentsDir, { withFileTypes: true })) {
        if (!subagentEntry.isFile() || !subagentEntry.name.endsWith(".jsonl")) {
          continue;
        }
        const sessionId = subagentEntry.name.replace(/^agent-/, "").replace(/\.jsonl$/, "");
        locators.set(sessionId, {
          sessionId,
          kind: "sidechain",
          parentSessionId: entry.name
        });
      }
    }

    const legacyTranscriptsDir = path.join(this.getLegacyWorkspaceDir(workspaceRef), "transcripts");
    if (fs.existsSync(legacyTranscriptsDir)) {
      for (const entry of fs.readdirSync(legacyTranscriptsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
          continue;
        }
        const sessionId = entry.name.replace(/\.jsonl$/, "");
        if (!locators.has(sessionId)) {
          locators.set(sessionId, {
            sessionId,
            kind: "primary",
            parentSessionId: null
          });
        }
      }
    }

    return [...locators.values()];
  }
}
