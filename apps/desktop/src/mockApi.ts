import type {
  AppStateSnapshot,
  AppSettings,
  DesktopApi,
  ExportSkillInput,
  ImportSkillInput,
  ReloadSkillsInput,
  RuntimeEvent,
  WorkspaceSnapshot,
  SidebarSnapshot
} from "@paopao/shared";

const mockWorkspace: WorkspaceSnapshot = {
  id: "mock-ws-1",
  name: "mock-project",
  rootPath: "/Users/mock/mock-project",
  folders: [
    {
      id: "fld-1",
      name: "mock-project",
      path: "/Users/mock/mock-project",
      isDefaultCwd: true,
      addedAt: new Date().toISOString()
    }
  ],
  defaultFolderId: "fld-1",
  createdAt: new Date().toISOString(),
  lastOpenedAt: new Date().toISOString()
};

const mockSidebar: SidebarSnapshot = {
  groups: [
    {
      workspace: mockWorkspace,
      sessions: [],
      currentSessionId: null,
      isCollapsed: false,
      isOverflowExpanded: false
    }
  ],
  activeWorkspaceId: "mock-ws-1",
  activeSessionId: null
};

const mockAppState: AppStateSnapshot = {
  sidebar: mockSidebar,
  workspace: mockWorkspace,
  session: null,
  sessions: [],
  tasks: [],
  messages: [],
  skillLibrary: {
    skills: []
  },
  browserSession: null
};

const mockSettings: AppSettings = {
  accessPermission: "workspace_only",
  llmBaseUrl: "https://example.com/v1",
  llmApiKey: "mock-api-key",
  llmModel: "astron-code-latest",
  llmContextWindowTokens: 128_000,
  llmMaxOutputTokens: 8_192,
  maxToolIterations: 1_000,
  isTaskPanelCollapsed: false
};

export const createMockApi = (): DesktopApi => {
  console.warn("Using Mock DesktopApi. Only for browser development.");
  let listeners: Array<(event: RuntimeEvent) => void> = [];

  const api: DesktopApi = {
    bootstrapApp: async () => mockAppState,
    openWorkspace: async () => mockAppState,
    createWorkspace: async () => mockAppState,
    addWorkspaceFolders: async () => mockAppState,
    removeWorkspaceFolder: async () => mockAppState,
    setWorkspaceDefaultFolder: async () => mockAppState,
    renameWorkspace: async () => mockAppState,
    closeWorkspace: async () => mockAppState,
    openWorkspaceInFinder: async () => {},
    openAttachment: async () => {},
    saveAttachment: async () => {},
    getAppSettings: async () => mockSettings,
    updateAppSettings: async (input) => ({ ...mockSettings, ...input }),
    sendMessage: async () => {
      throw new Error("Mock sendMessage is not implemented");
    },
    continueSession: async () => {
      throw new Error("Mock continueSession is not implemented");
    },
    listWorkspaceDirectory: async () => {
      return { entries: [] };
    },
    createSession: async () => mockAppState,
    selectSession: async () => mockAppState,
    renameSession: async () => mockAppState,
    deleteSession: async () => mockAppState,
    cancelSession: async () => mockAppState,
    truncateSession: async () => null,
    reorderWorkspaces: async () => mockAppState,
    setWorkspaceCollapsed: async () => mockAppState,
    setWorkspaceOverflowExpanded: async () => mockAppState,
    setWorkspaceSessionListMode: async () => mockAppState,
    listAutomations: async () => [],
    getAutomation: async () => null,
    createAutomation: async (input) => ({
      id: "automation_mock",
      workspaceId: input.workspaceId,
      workspaceRoot: mockWorkspace.rootPath,
      name: input.name,
      prompt: input.prompt,
      kind: "heartbeat",
      status: input.status ?? "active",
      sessionStrategy: "new_session",
      schedule: input.schedule,
      lastRunAt: null,
      nextRunAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }),
    updateAutomation: async () => {
      throw new Error("Mock updateAutomation is not implemented");
    },
    deleteAutomation: async () => {},
    listAutomationRuns: async () => [],
    triggerAutomationNow: async () => {
      throw new Error("Mock triggerAutomationNow is not implemented");
    },
    reloadSkills: async (_input: ReloadSkillsInput = {}) => mockAppState,
    importSkill: async (_input: ImportSkillInput) => mockAppState,
    exportSkill: async (_input: ExportSkillInput) => mockAppState,
    openExternalPath: async () => {},
    openInstructionsFile: async () => {},
    readCustomInstructionsPreview: async () => ({
      content: "# Mock Instructions",
      effectivePath: "/mock/.paopao/AGENTS.md",
      exists: true,
      characterCount: 19
    }),
    onRuntimeEvent: (listener) => {
      listeners.push(listener);
      return () => {
        listeners = listeners.filter((l) => l !== listener);
      };
    }
  };

  return api;
};
