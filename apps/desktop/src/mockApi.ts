import type {
  AppStateSnapshot,
  AppSettings,
  CloseWorkspaceInput,
  OpenWorkspaceInFinderInput,
  SendMessageInput,
  SendMessageResult,
  ContinueSessionInput,
  ContinueSessionResult,
  CreateSessionInput,
  ExportSkillInput,
  ImportSkillInput,
  SelectSessionInput,
  ReloadSkillsInput,
  DeleteSessionInput,
  CancelSessionInput,
  ReorderWorkspacesInput,
  SetWorkspaceCollapsedInput,
  SetWorkspaceOverflowExpandedInput,
  SubmitSkillFeedbackInput,
  RuntimeEvent,
  DesktopApi,
  WorkspaceSnapshot,
  SidebarSnapshot
} from "@paopao/shared";

const mockWorkspace: WorkspaceSnapshot = {
  id: "mock-ws-1",
  name: "mock-project",
  rootPath: "/Users/mock/mock-project",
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
    skills: [],
    activeSkills: []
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
  websearchKey: ""
};

export const createMockApi = (): DesktopApi => {
  console.warn("Using Mock DesktopApi. Only for browser development.");
  let listeners: Array<(event: RuntimeEvent) => void> = [];

  const api: DesktopApi = {
    bootstrapApp: async () => mockAppState,
    openWorkspace: async () => mockAppState,
    closeWorkspace: async () => mockAppState,
    openWorkspaceInFinder: async () => {},
    getAppSettings: async () => mockSettings,
    updateAppSettings: async (input) => ({ ...mockSettings, ...input }),
    sendMessage: async () => {
      throw new Error("Mock sendMessage is not implemented");
    },
    continueSession: async () => {
      throw new Error("Mock continueSession is not implemented");
    },
    createSession: async () => mockAppState,
    selectSession: async () => mockAppState,
    renameSession: async () => mockAppState,
    deleteSession: async () => mockAppState,
    cancelSession: async () => mockAppState,
    reorderWorkspaces: async () => mockAppState,
    setWorkspaceCollapsed: async () => mockAppState,
    setWorkspaceOverflowExpanded: async () => mockAppState,
    reloadSkills: async (_input: ReloadSkillsInput = {}) => mockAppState,
    importSkill: async (_input: ImportSkillInput) => mockAppState,
    exportSkill: async (_input: ExportSkillInput) => mockAppState,
    submitSkillFeedback: async (_input: SubmitSkillFeedbackInput) => mockAppState,
    onRuntimeEvent: (listener) => {
      listeners.push(listener);
      return () => {
        listeners = listeners.filter((l) => l !== listener);
      };
    }
  };

  return api;
};
