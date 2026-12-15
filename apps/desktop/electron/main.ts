import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, protocol, shell } from "electron";
import { createPaopaoRuntime, syncProcessShellEnvironment } from "@paopao/runtime";
import {
  createAppLogger,
  resolveProcessRuntimeInfo,
  resolveLogFilePath,
  setupProcessLogging
} from "../../../packages/runtime/src/logging/logger";
import {
  APP_AUTHOR,
  APP_BUNDLE_ID,
  APP_CONTACT,
  APP_DESCRIPTION,
  APP_DISPLAY_NAME
} from "../src/appMetadata";
import type {
  AppSettings,
  CreateWorkspaceInput,
  AddWorkspaceFoldersInput,
  RemoveWorkspaceFolderInput,
  SetWorkspaceDefaultFolderInput,
  RenameWorkspaceInput,
  CreateAutomationInput,
  CancelSessionInput,
  CloseWorkspaceInput,
  ContinueSessionInput,
  CreateSessionInput,
  DeleteAutomationInput,
  DeleteSessionInput,
  ExportSkillInput,
  GetAutomationInput,
  ImportSkillInput,
  ListAutomationsInput,
  ListWorkspaceDirectoryInput,
  ImportMcpServersJsonInput,
  McpServerActionInput,
  ToggleMcpServerInput,
  UpsertMcpServerInput,
  OpenAttachmentInput,
  OpenWorkspaceInFinderInput,
  ReloadSkillsInput,
  RenameSessionInput,
  ReorderWorkspacesInput,
  ResolveToolApprovalInput,
  SaveAttachmentInput,
  SelectSessionInput,
  SetWorkspaceCollapsedInput,
  SetWorkspaceSessionListModeInput,
  SetWorkspaceOverflowExpandedInput,
  SendMessageInput,
  TriggerAutomationInput,
  UpdateAutomationInput,
  UpdateSessionModelInput
} from "@paopao/shared";

const logger = createAppLogger({ name: "paopaobot-desktop" }).child({
  scope: "desktop-main"
});

/**
 * 由 vite.config.ts 的 define 注入的编译期常量（本次打包时间）。
 * 该常量只在 vite 构建产物中存在，因此读取时必须做 typeof 保护。
 */
declare const __PAOPAO_BUILD_TIME__: string;

function resolveBuildTimeText(): string {
  if (typeof __PAOPAO_BUILD_TIME__ === "string" && __PAOPAO_BUILD_TIME__) {
    return __PAOPAO_BUILD_TIME__;
  }

  return "未知（开发模式）";
}

setupProcessLogging(logger);
syncProcessShellEnvironment();

protocol.registerSchemesAsPrivileged([
  {
    scheme: "paopao-attachment",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true
    }
  }
]);

let runtime: ReturnType<typeof createPaopaoRuntime>;

let mainWindow: BrowserWindow | null = null;

function resolveRepoRoot(): string {
  return app.isPackaged ? app.getAppPath() : path.resolve(__dirname, "../../..");
}

function resolveBuiltinSkillsRoot(): string {
  const repoRoot = resolveRepoRoot();
  return app.isPackaged
    ? path.join(process.resourcesPath, "builtin-skills")
    : path.join(repoRoot, "packages", "runtime", "skills", "builtin");
}

function resolveDesktopAssetPath(...relativePath: string[]): string | null {
  const repoRoot = resolveRepoRoot();
  const candidates = [
    path.join(app.getAppPath(), ...relativePath),
    path.join(app.getAppPath(), "dist", ...relativePath),
    path.join(process.resourcesPath, "app.asar.unpacked", "dist", ...relativePath),
    path.join(process.resourcesPath, "dist", ...relativePath),
    path.join(repoRoot, "apps/desktop/public", ...relativePath)
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function loadAppIcon(): Electron.NativeImage | null {
  const iconPath = resolveDesktopAssetPath("icon.png");
  if (!iconPath) {
    logger.warn("App icon was not found on disk");
    return null;
  }

  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    logger.warn({ iconPath }, "App icon was found but could not be decoded");
    return null;
  }

  return icon;
}

function registerWindowLogging(window: BrowserWindow): void {
  window.webContents.on("render-process-gone", (_event, details) => {
    logger.error({ details }, "Renderer process gone");
  });

  window.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      logger.error(
        { errorCode, errorDescription, validatedURL, isMainFrame },
        "Window failed to load"
      );
    }
  );

  window.on("unresponsive", () => {
    logger.warn("Main window became unresponsive");
  });

  window.on("closed", () => {
    logger.info("Main window closed");
  });
}

const SENSITIVE_LOG_KEYS = new Set([
  "headers",
  "env",
  "rawjson",
  "authorization",
  "apikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "secret",
  "clientsecret",
  "password"
]);

function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (depth > 4) {
    return "[TRUNCATED]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((item) => sanitizeLogValue(item, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_LOG_KEYS.has(key.toLowerCase())) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = sanitizeLogValue(item, depth + 1);
    }
  }
  return result;
}

function handleIpc<Args extends unknown[], Result>(
  channel: string,
  handler: (...args: Args) => Promise<Result> | Result
): void {
  ipcMain.handle(channel, async (_event, ...args: Args) => {
    try {
      logger.debug({ channel, args: sanitizeLogValue(args) }, "IPC request received");
      return await handler(...args);
    } catch (error) {
      logger.error({ channel, err: error }, "IPC request failed");
      throw error;
    }
  });
}

function broadcastRuntimeEvent(): void {
  runtime.subscribe((event) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }

    logger.debug({ eventType: event.eventType }, "Forwarding runtime event to renderer");
    mainWindow.webContents.send("paopao:runtime-event", event);
  });
}

async function createMainWindow(): Promise<void> {
  const appIcon = loadAppIcon();

  mainWindow = new BrowserWindow({
    title: APP_DISPLAY_NAME,
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: "#0c111d",
    icon: appIcon ?? undefined,
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist-electron/preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  registerWindowLogging(mainWindow);
  logger.info(
    {
      logFile: resolveLogFilePath(),
      devServerUrl: process.env.VITE_DEV_SERVER_URL ?? null
    },
    "Main window created"
  );

  if (process.env.VITE_DEV_SERVER_URL) {
    await mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    await mainWindow.loadFile(path.join(app.getAppPath(), "dist/index.html"));
  }
}

app.setName(APP_DISPLAY_NAME);
if (process.platform === "win32") {
  app.setAppUserModelId(APP_BUNDLE_ID);
}

app.whenReady().then(async () => {
  const appIcon = loadAppIcon();

  /**
   * credits 是 macOS 与 Windows 都会渲染的自定义文本字段，
   * 打包时间只能放在这里才能跨平台可见（version 字段仅 macOS 生效）。
   */
  app.setAboutPanelOptions({
    applicationName: APP_DISPLAY_NAME,
    applicationVersion: app.getVersion(),
    version: app.getVersion(),
    copyright: `${new Date().getFullYear()} ${APP_DISPLAY_NAME}`,
    credits: [
      APP_DESCRIPTION,
      `打包时间：${resolveBuildTimeText()}`,
      `作者：${APP_AUTHOR}`,
      `联系方式: ${APP_CONTACT}`
    ].join("\n")
  });
  /**
   * Windows/Linux 默认菜单没有「关于」入口，这里补一个仅 win32 生效的菜单。
   * 保留 fileMenu/editMenu/viewMenu/windowMenu 的 role，避免丢失复制粘贴、
   * 缩放、开发者工具等默认能力。
   */
  if (process.platform === "win32") {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: "fileMenu" },
        { role: "editMenu" },
        { role: "viewMenu" },
        { role: "windowMenu" },
        {
          label: "帮助",
          submenu: [
            {
              label: `关于 ${APP_DISPLAY_NAME}`,
              click: () => app.showAboutPanel()
            }
          ]
        }
      ])
    );
  }

  if (process.platform === "darwin" && app.dock && appIcon) {
    app.dock.setIcon(appIcon);
  }

  logger.info(
    {
      logFile: resolveLogFilePath(),
      repoRoot: resolveRepoRoot(),
      runtime: resolveProcessRuntimeInfo(process.argv[1] ?? null)
    },
    `${APP_DISPLAY_NAME} app ready`
  );
  runtime = createPaopaoRuntime({
    repoRoot: resolveRepoRoot(),
    builtinSkillsRoot: resolveBuiltinSkillsRoot()
  });
  broadcastRuntimeEvent();

  handleIpc("paopao:workspace-open", async (rootPath?: string) => {
    let nextRootPath = rootPath?.trim() ?? "";

    if (!nextRootPath) {
      const result = await dialog.showOpenDialog({
        title: "Open Workspace",
        properties: ["openDirectory", "multiSelections"]
      });

      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }

      if (result.filePaths.length > 1) {
        return runtime.createWorkspaceForApp({
          folderPaths: result.filePaths
        });
      }

      nextRootPath = result.filePaths[0];
    }

    return runtime.openWorkspaceForApp(nextRootPath);
  });

  handleIpc("paopao:workspace-create", (input: CreateWorkspaceInput) => {
    return runtime.createWorkspaceForApp(input);
  });

  handleIpc("paopao:workspace-add-folders", async (input: { workspaceId: string; folderPaths?: string[] }) => {
    let folderPaths = input.folderPaths ?? [];
    if (folderPaths.length === 0) {
      const result = await dialog.showOpenDialog({
        title: "Add Folders to Workspace",
        properties: ["openDirectory", "multiSelections"]
      });
      if (result.canceled || result.filePaths.length === 0) {
        return runtime.bootstrapApp();
      }
      folderPaths = result.filePaths;
    }
    return runtime.addWorkspaceFoldersForApp({
      workspaceId: input.workspaceId,
      folderPaths
    });
  });

  handleIpc("paopao:workspace-remove-folder", (input: RemoveWorkspaceFolderInput) => {
    return runtime.removeWorkspaceFolderForApp(input);
  });

  handleIpc("paopao:workspace-set-default-folder", (input: SetWorkspaceDefaultFolderInput) => {
    return runtime.setWorkspaceDefaultFolderForApp(input);
  });

  handleIpc("paopao:workspace-rename", (input: RenameWorkspaceInput) => {
    return runtime.renameWorkspaceForApp(input);
  });

  handleIpc("paopao:app-bootstrap", () => {
    return runtime.bootstrapApp();
  });

  handleIpc("paopao:workspace-close", (input: CloseWorkspaceInput) => {
    return runtime.closeWorkspaceForApp(input);
  });

  handleIpc("paopao:workspace-open-in-finder", async (input: OpenWorkspaceInFinderInput) => {
    if (input.folderPath && fs.existsSync(input.folderPath)) {
      await shell.openPath(input.folderPath);
      return;
    }
    const rootPath = runtime.getOpenWorkspaceRoot(input.workspaceId);
    if (!rootPath) {
      throw new Error("Workspace not found.");
    }

    await shell.openPath(rootPath);
  });

  handleIpc("paopao:attachment-open", async (input: OpenAttachmentInput) => {
    const storagePath = runtime.getAttachmentStoragePath(input);
    await shell.openPath(storagePath);
  });

  handleIpc("paopao:attachment-save", async (input: SaveAttachmentInput) => {
    const storagePath = runtime.getAttachmentStoragePath(input);
    const result = await dialog.showSaveDialog({
      title: "Save Attachment",
      defaultPath: path.basename(storagePath)
    });
    if (result.canceled || !result.filePath) {
      return;
    }
    fs.copyFileSync(storagePath, result.filePath);
  });

  handleIpc("paopao:app-settings-get", () => {
    return runtime.getAppSettings();
  });

  handleIpc("paopao:app-settings-update", (input: Partial<AppSettings>) => {
    return runtime.updateAppSettings(input);
  });

  handleIpc("paopao:shell:open-path", async (targetPath: string) => {
    if (targetPath && typeof targetPath === "string") {
      try {
        let resolved = targetPath.trim();
        if (resolved === "~" || resolved.startsWith(`~${path.sep}`) || resolved.startsWith("~/")) {
          resolved = path.join(os.homedir(), resolved.slice(1).replace(/^[/\\]/, ""));
        }
        resolved = path.resolve(resolved);
        // 若用户点击打开尚未创建的 mcp-servers.json，先初始化空配置文件再打开
        if (!fs.existsSync(resolved) && path.basename(resolved) === "mcp-servers.json" && path.basename(path.dirname(resolved)) === ".paopao") {
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, '{\n  "mcpServers": {}\n}\n', { encoding: "utf8", mode: 0o600 });
        }
        if (fs.existsSync(resolved)) {
          await shell.openPath(resolved);
        }
      } catch (error) {
        logger.warn({ err: error, targetPath }, "Failed to open path");
      }
    }
  });

  handleIpc("paopao:shell:open-instructions", async () => {
    try {
      const targetPath = runtime.ensureCustomInstructionsFile();
      if (fs.existsSync(targetPath)) {
        await shell.openPath(targetPath);
      }
    } catch (error) {
      logger.warn({ err: error }, "Failed to open instructions file in external editor");
    }
  });

  handleIpc("paopao:instructions-preview-get", () => {
    return runtime.readCustomInstructionsPreview();
  });

  handleIpc("paopao:chat-send-message", (input: SendMessageInput) => {
    return runtime.sendMessage(input);
  });

  handleIpc("paopao:session-continue", (input: ContinueSessionInput) => {
    return runtime.continueSession(input);
  });

  handleIpc("paopao:session-create", (input: CreateSessionInput) => {
    return runtime.createSessionForApp(input);
  });

  handleIpc("paopao:session-select", (input: SelectSessionInput) => {
    return runtime.selectSessionForApp(input);
  });

  handleIpc("paopao:session-update-model", (input: UpdateSessionModelInput) => {
    return runtime.updateSessionModelForApp(input);
  });

  handleIpc("paopao:session-rename", (input: RenameSessionInput) => {
    return runtime.renameSessionForApp(input);
  });

  handleIpc("paopao:session-delete", (input: DeleteSessionInput) => {
    return runtime.deleteSessionForApp(input);
  });

  handleIpc("paopao:session-cancel", (input: CancelSessionInput) => {
    return runtime.cancelSessionForApp(input);
  });

  handleIpc(
    "paopao:session-truncate",
    (input: {
      workspaceId: string;
      sessionId: string;
      upToSequenceNo: number;
      newPrompt?: string;
      attachments?: import("@paopao/shared").PendingAttachmentInput[];
    }) => {
      return runtime.truncateSessionAndRetry(input);
    }
  );

  handleIpc("paopao:workspace-reorder", (input: ReorderWorkspacesInput) => {
    return runtime.reorderWorkspacesForApp(input);
  });

  handleIpc("paopao:workspace-collapse", (input: SetWorkspaceCollapsedInput) => {
    return runtime.setWorkspaceCollapsedForApp(input);
  });

  handleIpc("paopao:workspace-overflow", (input: SetWorkspaceOverflowExpandedInput) => {
    return runtime.setWorkspaceOverflowExpandedForApp(input);
  });

  handleIpc("paopao:workspace-session-list-mode", (input: SetWorkspaceSessionListModeInput) => {
    return runtime.setWorkspaceSessionListModeForApp(input);
  });

  handleIpc("paopao:automations-list", (input?: ListAutomationsInput) => {
    return runtime.listAutomationsForApp(input);
  });

  handleIpc("paopao:automation-get", (input: GetAutomationInput) => {
    return runtime.getAutomationForApp(input);
  });

  handleIpc("paopao:automation-create", (input: CreateAutomationInput) => {
    return runtime.createAutomationForApp(input);
  });

  handleIpc("paopao:automation-update", (input: UpdateAutomationInput) => {
    return runtime.updateAutomationForApp(input);
  });

  handleIpc("paopao:automation-delete", (input: DeleteAutomationInput) => {
    return runtime.deleteAutomationForApp(input);
  });

  handleIpc("paopao:automation-runs-list", (input: GetAutomationInput) => {
    return runtime.listAutomationRunsForApp(input);
  });

  handleIpc("paopao:automation-trigger-now", (input: TriggerAutomationInput) => {
    return runtime.triggerAutomationNowForApp(input);
  });

  handleIpc("paopao:tool-approval-resolve", (input: ResolveToolApprovalInput) => {
    runtime.resolveToolApprovalForApp(input);
  });

  handleIpc("paopao:workspace-list-directory", (input: ListWorkspaceDirectoryInput) => {
    return runtime.listWorkspaceDirectoryForApp(input);
  });

  handleIpc("paopao:skills-reload", (input: ReloadSkillsInput = {}) => {
    return runtime.reloadSkillsForApp(input);
  });

  handleIpc("paopao:skills-import", async (input: ImportSkillInput) => {
    let sourcePath = input.sourcePath?.trim() ?? "";
    if (!sourcePath) {
      const result = await dialog.showOpenDialog({
        title: "Import Skill",
        properties: ["openDirectory"]
      });
      if (result.canceled || result.filePaths.length === 0) {
        return runtime.bootstrapApp();
      }
      sourcePath = result.filePaths[0];
    }

    return runtime.importSkillForApp({
      ...input,
      sourcePath
    });
  });

  handleIpc("paopao:skills-export", async (input: ExportSkillInput) => {
    let destinationPath = input.destinationPath?.trim() ?? "";
    if (!destinationPath) {
      const result = await dialog.showOpenDialog({
        title: "Export Skill",
        properties: ["openDirectory", "createDirectory"]
      });
      if (result.canceled || result.filePaths.length === 0) {
        return runtime.bootstrapApp();
      }
      destinationPath = result.filePaths[0];
    }

    return runtime.exportSkillForApp({
      ...input,
      destinationPath
    });
  });

  handleIpc("paopao:mcp-servers-get", (workspaceId?: string | null) => {
    return runtime.getMcpServersForApp(workspaceId);
  });

  handleIpc("paopao:mcp-server-upsert", (input: UpsertMcpServerInput) => {
    return runtime.upsertMcpServerForApp(input);
  });

  handleIpc("paopao:mcp-server-delete", (input: McpServerActionInput) => {
    return runtime.deleteMcpServerForApp(input);
  });

  handleIpc("paopao:mcp-server-toggle", (input: ToggleMcpServerInput) => {
    return runtime.toggleMcpServerForApp(input);
  });

  handleIpc("paopao:mcp-server-trust", (input: McpServerActionInput) => {
    return runtime.trustMcpServerForApp(input);
  });

  handleIpc("paopao:mcp-server-authenticate", (input: McpServerActionInput) => {
    return runtime.authenticateMcpServerForApp({
      ...input,
      openBrowser: async (authUrl) => {
        await shell.openExternal(authUrl);
      }
    });
  });

  handleIpc("paopao:mcp-server-clear-auth", (input: McpServerActionInput) => {
    return runtime.clearMcpServerAuthForApp(input);
  });

  handleIpc("paopao:mcp-server-reload", (input: McpServerActionInput) => {
    return runtime.reloadMcpServerForApp(input);
  });

  handleIpc("paopao:mcp-servers-reload-all", (workspaceId?: string | null) => {
    return runtime.reloadAllMcpServersForApp(workspaceId);
  });

  handleIpc("paopao:mcp-servers-import-json", (input: ImportMcpServersJsonInput) => {
    return runtime.importMcpServersJsonForApp(input);
  });

  protocol.handle("paopao-attachment", async (request) => {
    try {
      const requestUrl = new URL(request.url);
      const rawPath =
        requestUrl.searchParams.get("path") ??
        decodeURIComponent(requestUrl.pathname.replace(/^\/+/, ""));
      const filePath = path.normalize(rawPath);
      if (!fs.existsSync(filePath)) {
        logger.warn({ requestUrl: request.url, filePath }, "Attachment preview file not found");
        return new Response("Attachment not found.", { status: 404 });
      }

      return net.fetch(pathToFileURL(filePath).toString());
    } catch (error) {
      logger.error({ err: error, requestUrl: request.url }, "Failed to resolve attachment preview URL");
      return new Response("Failed to load attachment.", { status: 500 });
    }
  });

  ipcMain.on(
    "paopao:renderer-log",
    (
      _event,
      payload: {
        level: "error" | "warn";
        message: string;
        detail?: Record<string, unknown>;
      }
    ) => {
      const rendererLogger = logger.child({ scope: "renderer" });
      if (payload.level === "warn") {
        rendererLogger.warn(payload.detail ?? {}, payload.message);
      } else {
        rendererLogger.error(payload.detail ?? {}, payload.message);
      }
    }
  );

  app.on("child-process-gone", (_event, details) => {
    logger.error({ details }, "Electron child process gone");
  });

  await createMainWindow();

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createMainWindow();
    }
  });

  app.on("before-quit", () => {
    void runtime.dispose();
  });
});

app.on("window-all-closed", () => {
  logger.info("All windows closed");
  if (process.platform !== "darwin") {
    app.quit();
  }
});
