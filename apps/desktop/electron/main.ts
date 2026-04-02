import path from "node:path";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { createPaopaoRuntime } from "../../../packages/runtime/src/index";
import type {
  ChatSendMessageInput,
  TaskDetailInput,
  TaskListInput
} from "../../../packages/shared/src/index";

const repoRoot = path.resolve(__dirname, "../../..");
const runtime = createPaopaoRuntime({ repoRoot });

let mainWindow: BrowserWindow | null = null;

function broadcastRuntimeEvent(): void {
  runtime.subscribe((event) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }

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

  if (process.env.VITE_DEV_SERVER_URL) {
    await mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    await mainWindow.loadFile(path.join(app.getAppPath(), "dist/index.html"));
  }
}

app.whenReady().then(async () => {
  broadcastRuntimeEvent();

  ipcMain.handle("paopao:workspace-open", async (_event, rootPath?: string) => {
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

    return runtime.openWorkspace(nextRootPath);
  });

  ipcMain.handle("paopao:chat-send-message", (_event, input: ChatSendMessageInput) => {
    return runtime.sendMessage(input);
  });

  ipcMain.handle("paopao:task-list", (_event, input: TaskListInput) => {
    return runtime.listTasks(input);
  });

  ipcMain.handle("paopao:task-detail", (_event, input: TaskDetailInput) => {
    return runtime.getTaskDetail(input);
  });

  await createMainWindow();

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
