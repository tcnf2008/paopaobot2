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
  SelectSessionInput,
  DeleteSessionInput,
  CancelSessionInput,
  ReorderWorkspacesInput,
  SetWorkspaceCollapsedInput,
  SetWorkspaceOverflowExpandedInput,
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
  messages: []
};

const mockSettings: AppSettings = {
  accessPermission: "workspace_only"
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
    deleteSession: async () => mockAppState,
    cancelSession: async () => mockAppState,
    reorderWorkspaces: async () => mockAppState,
    setWorkspaceCollapsed: async () => mockAppState,
    setWorkspaceOverflowExpanded: async () => mockAppState,
    onRuntimeEvent: (listener) => {
      listeners.push(listener);
      return () => {
        listeners = listeners.filter((l) => l !== listener);
      };
    }
  };

  return api;
};
