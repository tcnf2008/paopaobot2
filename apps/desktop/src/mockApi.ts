import {
  resolveDefaultModel,
  resolveThinkingEffortForModel,
  type AppStateSnapshot,
  type AppSettings,
  type DesktopApi,
  type ExportSkillInput,
  type ImportSkillInput,
  type ReloadSkillsInput,
  type RuntimeEvent,
  type WorkspaceSnapshot,
  type SidebarSnapshot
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
  models: [
    {
      id: "mdl_mock_claude",
      name: "Claude Sonnet 4.5",
      apiProtocol: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKey: "mock-api-key",
      model: "claude-sonnet-4-5",
      contextWindowTokens: 200_000,
      maxOutputTokens: 16_384,
      thinking: {
        enabled: true,
        protocol: "anthropic_budget",
        supportedEfforts: ["off", "low", "medium", "high"],
        defaultEffort: "medium"
      }
    },
    {
      id: "mdl_mock_gpt5",
      name: "GPT-5",
      apiProtocol: "openai_compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "mock-api-key",
      model: "gpt-5",
      contextWindowTokens: 128_000,
      maxOutputTokens: 8_192,
      thinking: {
        enabled: true,
        protocol: "openai_reasoning_effort",
        supportedEfforts: ["minimal", "low", "medium", "high"],
        defaultEffort: "medium"
      }
    },
    {
      id: "mdl_mock_astron",
      name: "Astron Code",
      apiProtocol: "openai_compatible",
      baseUrl: "https://example.com/v1",
      apiKey: "mock-api-key",
      model: "astron-code-latest",
      contextWindowTokens: 128_000,
      maxOutputTokens: 8_192,
      thinking: {
        enabled: false,
        protocol: "auto",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium"
      }
    }
  ],
  defaultModelId: "mdl_mock_claude",
  lastUsedModelId: "mdl_mock_claude",
  lastUsedThinkingEffort: "medium",
  llmBaseUrl: "https://api.anthropic.com",
  llmApiKey: "mock-api-key",
  llmModel: "claude-sonnet-4-5",
  llmContextWindowTokens: 200_000,
  llmMaxOutputTokens: 16_384,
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
    updateAppSettings: async (input) => {
      const merged = { ...mockSettings, ...input };
      const def = resolveDefaultModel(merged);
      return {
        ...merged,
        llmBaseUrl: def?.baseUrl ?? merged.llmBaseUrl,
        llmApiKey: def?.apiKey ?? merged.llmApiKey,
        llmModel: def?.model ?? merged.llmModel,
        llmContextWindowTokens: def?.contextWindowTokens ?? merged.llmContextWindowTokens,
        llmMaxOutputTokens: def?.maxOutputTokens ?? merged.llmMaxOutputTokens
      };
    },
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
    updateSessionModel: async (input) => {
      const target = mockSettings.models.find((m) => m.id === input.modelId);
      const effort = target ? resolveThinkingEffortForModel(target, input.thinkingEffort) : null;
      return {
        ...mockAppState,
        session: mockAppState.session
          ? {
              ...mockAppState.session,
              modelId: target?.id ?? input.modelId,
              thinkingEffort: effort
            }
          : null
      };
    },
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
    resolveToolApproval: async () => {},
    getMcpServers: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
    }),
    upsertMcpServer: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
    }),
    deleteMcpServer: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
    }),
    toggleMcpServer: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
    }),
    trustMcpServer: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
    }),
    authenticateMcpServer: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
    }),
    clearMcpServerAuth: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
    }),
    reloadMcpServer: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
    }),
    reloadAllMcpServers: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
    }),
    importMcpServersJson: async () => ({
      workspaceId: null,
      workspaceRoot: null,
      globalConfigPath: "~/.paopao/mcp-servers.json",
      workspaceConfigPath: null,
      servers: []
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
