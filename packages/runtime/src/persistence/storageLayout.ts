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
  workspaceIdFromRoot: (rootPath: string) => string;
};

export type SessionLocator = {
  sessionId: string;
  kind: "primary" | "sidechain";
  parentSessionId: string | null;
};

export class StorageLayout {
  constructor(private readonly options: StorageLayoutOptions) {}

  private listProjectDirEntries(rootPath: string): fs.Dirent[] {
    const projectDir = this.getProjectDir(rootPath);
    if (!fs.existsSync(projectDir)) {
      return [];
    }

    return fs.readdirSync(projectDir, { withFileTypes: true });
  }

  getProjectDir(rootPath: string): string {
    return path.join(this.getProjectsDir(), sanitizeProjectPath(rootPath));
  }

  getProjectsDir(): string {
    return path.join(this.options.dataRoot, "projects");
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

  getLegacyWorkspaceSkillsDir(rootPath: string): string {
    return path.join(rootPath, ".paopao", "skills");
  }

  getWorkspaceRuntimeDir(rootPath: string): string {
    return path.join(rootPath, ".paopao");
  }

  getWorkspaceSessionsDir(rootPath: string): string {
    return path.join(this.getWorkspaceRuntimeDir(rootPath), "sessions");
  }

  getWorkspaceSessionDir(rootPath: string, sessionId: string): string {
    return path.join(this.getWorkspaceSessionsDir(rootPath), sessionId);
  }

  getSessionOutputDir(rootPath: string, sessionId: string): string {
    return path.join(this.getWorkspaceSessionDir(rootPath, sessionId), "outputs");
  }

  getWorkspaceTempDir(rootPath: string): string {
    return path.join(
      os.tmpdir(),
      "paopao",
      "workspaces",
      this.options.workspaceIdFromRoot(rootPath)
    );
  }

  getSessionTempDir(rootPath: string, sessionId: string): string {
    return path.join(this.getWorkspaceTempDir(rootPath), "sessions", sessionId);
  }

  getSessionScratchDir(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionTempDir(rootPath, sessionId), "scratchpad");
  }

  getSessionSkillsPath(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "other", "skills", "usage.json");
  }

  getLegacyWorkspaceDir(rootPath: string): string {
    return path.join(this.getLegacyWorkspacesDir(), this.options.workspaceIdFromRoot(rootPath));
  }

  getLegacyWorkspacesDir(): string {
    return path.join(this.options.dataRoot, "workspaces");
  }

  getWorkspaceStatePath(rootPath: string): string {
    return path.join(this.getProjectDir(rootPath), "workspace.json");
  }

  getLegacyWorkspaceStatePath(rootPath: string): string {
    return path.join(this.getLegacyWorkspaceDir(rootPath), "workspace.json");
  }

  getSessionDir(rootPath: string, sessionId: string): string {
    return path.join(this.getProjectDir(rootPath), sessionId);
  }

  getSessionStatePath(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "other", "session.json");
  }

  getLegacySessionStatePath(rootPath: string, sessionId: string): string {
    return path.join(this.getLegacyWorkspaceDir(rootPath), "sessions", `${sessionId}.json`);
  }

  getMainTranscriptPath(rootPath: string, sessionId: string): string {
    return path.join(this.getProjectDir(rootPath), `${sessionId}-session.jsonl`);
  }

  getLegacyTranscriptPath(rootPath: string, sessionId: string): string {
    return path.join(this.getLegacyWorkspaceDir(rootPath), "transcripts", `${sessionId}.jsonl`);
  }

  getSubagentTranscriptPath(rootPath: string, parentSessionId: string, agentId: string): string {
    return path.join(
      this.getSessionDir(rootPath, parentSessionId),
      "subagents",
      `agent-${agentId}.jsonl`
    );
  }

  getSubagentMetaPath(rootPath: string, parentSessionId: string, agentId: string): string {
    return this.getSubagentTranscriptPath(rootPath, parentSessionId, agentId).replace(/\.jsonl$/, ".meta.json");
  }

  getToolResultsDir(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "tool-results");
  }

  getSessionAttachmentsDir(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "attachments");
  }

  getSessionAttachmentsFilesDir(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionAttachmentsDir(rootPath, sessionId), "files");
  }

  getSessionAttachmentsMetaDir(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionAttachmentsDir(rootPath, sessionId), "meta");
  }

  getSessionAttachmentFilePath(
    rootPath: string,
    sessionId: string,
    assetId: string,
    fileName: string
  ): string {
    return path.join(this.getSessionAttachmentsFilesDir(rootPath, sessionId), `${assetId}-${fileName}`);
  }

  getSessionAttachmentMetaPath(rootPath: string, sessionId: string, assetId: string): string {
    return path.join(this.getSessionAttachmentsMetaDir(rootPath, sessionId), `${assetId}.json`);
  }

  getCompactionPath(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "other", "compaction.json");
  }

  getSessionMemoryPath(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "other", "session-memory.md");
  }

  getSessionMemoryExtractionCursorPath(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "other", "memory-extraction-cursors.json");
  }

  getSessionBrowserStatePath(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "other", "browser", "session.json");
  }

  getSessionBrowserScreenshotsDir(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "browser-screenshots");
  }

  getMemoryDir(rootPath: string): string {
    return path.join(this.getProjectDir(rootPath), "memory");
  }

  getMemoryIndexPath(rootPath: string): string {
    return path.join(this.getMemoryDir(rootPath), "MEMORY.md");
  }

  getProjectMemorySchemaPath(rootPath: string): string {
    return path.join(this.getMemoryDir(rootPath), ".memory-schema.json");
  }

  getMemoryTopicPath(rootPath: string, slug: string): string {
    return path.join(this.getMemoryDir(rootPath), `${slug}.md`);
  }

  getAgentMemoryDir(rootPath: string, agentType: string): string {
    return path.join(this.options.dataRoot, "memory", "agent", agentType);
  }

  getAgentMemoryIndexPath(rootPath: string, agentType: string): string {
    return path.join(this.getAgentMemoryDir(rootPath, agentType), "MEMORY.md");
  }

  getAgentMemoryTopicPath(rootPath: string, agentType: string, slug: string): string {
    return path.join(this.getAgentMemoryDir(rootPath, agentType), `${slug}.md`);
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

  getLegacyCompactionPath(rootPath: string, sessionId: string): string {
    return path.join(this.getLegacyWorkspaceDir(rootPath), "compactions", `${sessionId}.json`);
  }

  getTasksDir(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "other", "tasks");
  }

  getTaskPath(rootPath: string, sessionId: string, taskId: string): string {
    return path.join(this.getTasksDir(rootPath, sessionId), `${taskId}.json`);
  }

  getLegacyTasksDir(rootPath: string): string {
    return path.join(this.getLegacyWorkspaceDir(rootPath), "tasks");
  }

  getLegacyTaskPath(rootPath: string, taskId: string): string {
    return path.join(this.getLegacyTasksDir(rootPath), `${taskId}.json`);
  }

  getRemoteAgentsDir(rootPath: string, sessionId: string): string {
    return path.join(this.getSessionDir(rootPath, sessionId), "remote-agents");
  }

  getRemoteAgentMetaPath(rootPath: string, sessionId: string, taskId: string): string {
    return path.join(this.getRemoteAgentsDir(rootPath, sessionId), `remote-agent-${taskId}.meta.json`);
  }

  ensureDir(filePath: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  resolveSessionStatePath(rootPath: string, sessionId: string): string | null {
    const preferred = this.getSessionStatePath(rootPath, sessionId);
    if (fs.existsSync(preferred)) {
      return preferred;
    }

    const legacy = this.getLegacySessionStatePath(rootPath, sessionId);
    if (fs.existsSync(legacy)) {
      return legacy;
    }

    return null;
  }

  resolveWorkspaceStatePath(rootPath: string): string | null {
    const preferred = this.getWorkspaceStatePath(rootPath);
    if (fs.existsSync(preferred)) {
      return preferred;
    }
    const legacy = this.getLegacyWorkspaceStatePath(rootPath);
    if (fs.existsSync(legacy)) {
      return legacy;
    }
    return null;
  }

  resolveTaskPath(rootPath: string, sessionId: string, taskId: string): string | null {
    const preferred = this.getTaskPath(rootPath, sessionId, taskId);
    if (fs.existsSync(preferred)) {
      return preferred;
    }
    const legacy = this.getLegacyTaskPath(rootPath, taskId);
    if (fs.existsSync(legacy)) {
      return legacy;
    }
    return null;
  }

  resolveCompactionPath(rootPath: string, sessionId: string): string | null {
    const preferred = this.getCompactionPath(rootPath, sessionId);
    if (fs.existsSync(preferred)) {
      return preferred;
    }
    const legacy = this.getLegacyCompactionPath(rootPath, sessionId);
    if (fs.existsSync(legacy)) {
      return legacy;
    }
    return null;
  }

  resolveTranscriptPath(rootPath: string, locator: SessionLocator): string | null {
    const primaryPath = this.getMainTranscriptPath(rootPath, locator.sessionId);
    if (fs.existsSync(primaryPath)) {
      return primaryPath;
    }

    if (locator.kind === "sidechain" && locator.parentSessionId) {
      const sidechainPath = this.getSubagentTranscriptPath(
        rootPath,
        locator.parentSessionId,
        locator.sessionId
      );
      if (fs.existsSync(sidechainPath)) {
        return sidechainPath;
      }
    }

    const legacy = this.getLegacyTranscriptPath(rootPath, locator.sessionId);
    if (fs.existsSync(legacy)) {
      return legacy;
    }

    return null;
  }

  findTranscriptLocator(rootPath: string, sessionId: string): SessionLocator | null {
    const mainTranscriptPath = this.getMainTranscriptPath(rootPath, sessionId);
    if (fs.existsSync(mainTranscriptPath)) {
      return {
        sessionId,
        kind: "primary",
        parentSessionId: null
      };
    }

    for (const entry of this.listProjectDirEntries(rootPath)) {
      if (!entry.isDirectory()) {
        continue;
      }

      const sidechainPath = this.getSubagentTranscriptPath(rootPath, entry.name, sessionId);
      if (fs.existsSync(sidechainPath)) {
        return {
          sessionId,
          kind: "sidechain",
          parentSessionId: entry.name
        };
      }
    }

    const legacyTranscriptPath = this.getLegacyTranscriptPath(rootPath, sessionId);
    if (fs.existsSync(legacyTranscriptPath)) {
      return {
        sessionId,
        kind: "primary",
        parentSessionId: null
      };
    }

    return null;
  }

  listTranscriptLocators(rootPath: string): SessionLocator[] {
    const locators = new Map<string, SessionLocator>();
    for (const entry of this.listProjectDirEntries(rootPath)) {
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

      const subagentsDir = path.join(this.getProjectDir(rootPath), entry.name, "subagents");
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

    const legacyTranscriptsDir = path.join(this.getLegacyWorkspaceDir(rootPath), "transcripts");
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
