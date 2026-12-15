import { contextBridge, ipcRenderer } from "electron";
import type {
  ContinueSessionInput,
  CreateSessionInput,
  DesktopApi,
  ExportSkillInput,
  ImportSkillInput,
  ListWorkspaceDirectoryInput,
  OpenAttachmentInput,
  ReloadSkillsInput,
  RenameSessionInput,
  RuntimeEvent,
  SaveAttachmentInput,
  SelectSessionInput,
  SendMessageInput
} from "@paopao/shared";

const api: DesktopApi = {
  bootstrapApp() {
    return ipcRenderer.invoke("paopao:app-bootstrap");
  },
  openWorkspace(rootPath?: string) {
    return ipcRenderer.invoke("paopao:workspace-open", rootPath);
  },
  createWorkspace(input) {
    return ipcRenderer.invoke("paopao:workspace-create", input);
  },
  addWorkspaceFolders(input) {
    return ipcRenderer.invoke("paopao:workspace-add-folders", input);
  },
  removeWorkspaceFolder(input) {
    return ipcRenderer.invoke("paopao:workspace-remove-folder", input);
  },
  setWorkspaceDefaultFolder(input) {
    return ipcRenderer.invoke("paopao:workspace-set-default-folder", input);
  },
  renameWorkspace(input) {
    return ipcRenderer.invoke("paopao:workspace-rename", input);
  },
  closeWorkspace(input) {
    return ipcRenderer.invoke("paopao:workspace-close", input);
  },
  openWorkspaceInFinder(input) {
    return ipcRenderer.invoke("paopao:workspace-open-in-finder", input);
  },
  openAttachment(input: OpenAttachmentInput) {
    return ipcRenderer.invoke("paopao:attachment-open", input);
  },
  saveAttachment(input: SaveAttachmentInput) {
    return ipcRenderer.invoke("paopao:attachment-save", input);
  },
  getAppSettings() {
    return ipcRenderer.invoke("paopao:app-settings-get");
  },
  updateAppSettings(input) {
    return ipcRenderer.invoke("paopao:app-settings-update", input);
  },
  openExternalPath(filePath: string) {
    return ipcRenderer.invoke("paopao:shell:open-path", filePath);
  },
  openInstructionsFile() {
    return ipcRenderer.invoke("paopao:shell:open-instructions");
  },
  readCustomInstructionsPreview() {
    return ipcRenderer.invoke("paopao:instructions-preview-get");
  },
  resolveToolApproval(input) {
    return ipcRenderer.invoke("paopao:tool-approval-resolve", input);
  },
  sendMessage(input: SendMessageInput) {
    return ipcRenderer.invoke("paopao:chat-send-message", input);
  },
  continueSession(input: ContinueSessionInput) {
    return ipcRenderer.invoke("paopao:session-continue", input);
  },
  createSession(input: CreateSessionInput) {
    return ipcRenderer.invoke("paopao:session-create", input);
  },
  selectSession(input: SelectSessionInput) {
    return ipcRenderer.invoke("paopao:session-select", input);
  },
  updateSessionModel(input) {
    return ipcRenderer.invoke("paopao:session-update-model", input);
  },
  renameSession(input: RenameSessionInput) {
    return ipcRenderer.invoke("paopao:session-rename", input);
  },
  deleteSession(input) {
    return ipcRenderer.invoke("paopao:session-delete", input);
  },
  cancelSession(input) {
    return ipcRenderer.invoke("paopao:session-cancel", input);
  },
  truncateSession(input) {
    return ipcRenderer.invoke("paopao:session-truncate", input);
  },
  reorderWorkspaces(input) {
    return ipcRenderer.invoke("paopao:workspace-reorder", input);
  },
  setWorkspaceCollapsed(input) {
    return ipcRenderer.invoke("paopao:workspace-collapse", input);
  },
  setWorkspaceOverflowExpanded(input) {
    return ipcRenderer.invoke("paopao:workspace-overflow", input);
  },
  setWorkspaceSessionListMode(input) {
    return ipcRenderer.invoke("paopao:workspace-session-list-mode", input);
  },
  listAutomations(input) {
    return ipcRenderer.invoke("paopao:automations-list", input);
  },
  getAutomation(input) {
    return ipcRenderer.invoke("paopao:automation-get", input);
  },
  createAutomation(input) {
    return ipcRenderer.invoke("paopao:automation-create", input);
  },
  updateAutomation(input) {
    return ipcRenderer.invoke("paopao:automation-update", input);
  },
  deleteAutomation(input) {
    return ipcRenderer.invoke("paopao:automation-delete", input);
  },
  listAutomationRuns(input) {
    return ipcRenderer.invoke("paopao:automation-runs-list", input);
  },
  triggerAutomationNow(input) {
    return ipcRenderer.invoke("paopao:automation-trigger-now", input);
  },
  listWorkspaceDirectory(input: ListWorkspaceDirectoryInput) {
    return ipcRenderer.invoke("paopao:workspace-list-directory", input);
  },
  reloadSkills(input: ReloadSkillsInput = {}) {
    return ipcRenderer.invoke("paopao:skills-reload", input);
  },
  importSkill(input: ImportSkillInput) {
    return ipcRenderer.invoke("paopao:skills-import", input);
  },
  exportSkill(input: ExportSkillInput) {
    return ipcRenderer.invoke("paopao:skills-export", input);
  },
  getMcpServers(workspaceId?: string | null) {
    return ipcRenderer.invoke("paopao:mcp-servers-get", workspaceId);
  },
  upsertMcpServer(input) {
    return ipcRenderer.invoke("paopao:mcp-server-upsert", input);
  },
  deleteMcpServer(input) {
    return ipcRenderer.invoke("paopao:mcp-server-delete", input);
  },
  toggleMcpServer(input) {
    return ipcRenderer.invoke("paopao:mcp-server-toggle", input);
  },
  trustMcpServer(input) {
    return ipcRenderer.invoke("paopao:mcp-server-trust", input);
  },
  authenticateMcpServer(input) {
    return ipcRenderer.invoke("paopao:mcp-server-authenticate", input);
  },
  clearMcpServerAuth(input) {
    return ipcRenderer.invoke("paopao:mcp-server-clear-auth", input);
  },
  reloadMcpServer(input) {
    return ipcRenderer.invoke("paopao:mcp-server-reload", input);
  },
  reloadAllMcpServers(workspaceId?: string | null) {
    return ipcRenderer.invoke("paopao:mcp-servers-reload-all", workspaceId);
  },
  importMcpServersJson(input) {
    return ipcRenderer.invoke("paopao:mcp-servers-import-json", input);
  },
  onRuntimeEvent(listener: (event: RuntimeEvent) => void) {
    const wrappedListener = (_event: Electron.IpcRendererEvent, payload: RuntimeEvent) => {
      listener(payload);
    };

    ipcRenderer.on("paopao:runtime-event", wrappedListener);

    return () => {
      ipcRenderer.removeListener("paopao:runtime-event", wrappedListener);
    };
  }
};

window.addEventListener("error", (event) => {
  ipcRenderer.send("paopao:renderer-log", {
    level: "error",
    message: event.message || "Renderer error event",
    detail: {
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
      stack:
        event.error instanceof Error
          ? event.error.stack
          : typeof event.error === "string"
            ? event.error
            : null
    }
  });
});

window.addEventListener("unhandledrejection", (event) => {
  const reason =
    event.reason instanceof Error
      ? {
          message: event.reason.message,
          stack: event.reason.stack
        }
      : {
          reason: event.reason
        };

  ipcRenderer.send("paopao:renderer-log", {
    level: "error",
    message: "Renderer unhandled rejection",
    detail: reason
  });
});

contextBridge.exposeInMainWorld("paopao", api);
