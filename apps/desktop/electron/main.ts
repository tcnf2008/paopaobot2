import path from "node:path";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { createPaopaoRuntime } from "@paopao/runtime";
import {
  createAppLogger,
  resolveProcessRuntimeInfo,
  resolveLogFilePath,
  setupProcessLogging
} from "../../../packages/runtime/src/logging/logger";
import type {
  AppSettings,
  CancelSessionInput,
  CloseWorkspaceInput,
  ContinueSessionInput,
  CreateSessionInput,
  DeleteSessionInput,
  ReorderWorkspacesInput,
  SelectSessionInput,
  SetWorkspaceCollapsedInput,
  SetWorkspaceOverflowExpandedInput,
  SendMessageInput
} from "@paopao/shared";

const repoRoot = path.resolve(__dirname, "../../..");
const logger = createAppLogger({ name: "paopaobot-desktop" }).child({
  scope: "desktop-main"
});
setupProcessLogging(logger);

const runtime = createPaopaoRuntime({ repoRoot });

let mainWindow: BrowserWindow | null = null;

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

function handleIpc<Args extends unknown[], Result>(
  channel: string,
  handler: (...args: Args) => Promise<Result> | Result
): void {
  ipcMain.handle(channel, async (_event, ...args: Args) => {
    try {
      logger.debug({ channel, args }, "IPC request received");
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
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1180,
    minHeight: 760,
    backgroundColor: "#0c111d",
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

app.whenReady().then(async () => {
  logger.info(
    {
      logFile: resolveLogFilePath(),
      repoRoot,
      runtime: resolveProcessRuntimeInfo(process.argv[1] ?? null),
      maxToolIterationsEnv: process.env.PAOPAO_MAX_TOOL_ITERATIONS ?? null
    },
    "Electron app ready"
  );
  broadcastRuntimeEvent();

  handleIpc("paopao:workspace-open", async (rootPath?: string) => {
    let nextRootPath = rootPath?.trim() ?? "";

    if (!nextRootPath) {
      const result = await dialog.showOpenDialog({
        title: "Open Workspace",
        properties: ["openDirectory"]
      });

      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }

      nextRootPath = result.filePaths[0];
    }

    return runtime.openWorkspaceForApp(nextRootPath);
  });

  handleIpc("paopao:app-bootstrap", () => {
    return runtime.bootstrapApp();
  });

  handleIpc("paopao:workspace-close", (input: CloseWorkspaceInput) => {
    return runtime.closeWorkspaceForApp(input);
  });

  handleIpc("paopao:workspace-open-in-finder", async (input: { workspaceId: string }) => {
    const snapshot = runtime.bootstrapApp();
    const group = snapshot.sidebar.groups.find((candidate) => candidate.workspace.id === input.workspaceId);
    if (!group) {
      throw new Error("Workspace not found.");
    }

    await shell.openPath(group.workspace.rootPath);
  });

  handleIpc("paopao:app-settings-get", () => {
    return runtime.getAppSettings();
  });

  handleIpc("paopao:app-settings-update", (input: Partial<AppSettings>) => {
    return runtime.updateAppSettings(input);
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

  handleIpc("paopao:session-delete", (input: DeleteSessionInput) => {
    return runtime.deleteSessionForApp(input);
  });

  handleIpc("paopao:session-cancel", (input: CancelSessionInput) => {
    return runtime.cancelSessionForApp(input);
  });

  handleIpc("paopao:workspace-reorder", (input: ReorderWorkspacesInput) => {
    return runtime.reorderWorkspacesForApp(input);
  });

  handleIpc("paopao:workspace-collapse", (input: SetWorkspaceCollapsedInput) => {
    return runtime.setWorkspaceCollapsedForApp(input);
  });

  handleIpc("paopao:workspace-overflow", (input: SetWorkspaceOverflowExpandedInput) => {
    return runtime.setWorkspaceOverflowExpandedForApp(input);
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
});

app.on("window-all-closed", () => {
  logger.info("All windows closed");
  if (process.platform !== "darwin") {
    app.quit();
  }
});
