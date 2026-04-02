import { contextBridge, ipcRenderer } from "electron";
import type {
  ChatSendMessageInput,
  DesktopApi,
  RuntimeEvent,
  TaskDetailInput,
  TaskListInput,
  TaskResumeInput,
  TaskRetryInput
} from "../../../packages/shared/src/index";

const api: DesktopApi = {
  openWorkspace(rootPath?: string) {
    return ipcRenderer.invoke("paopao:workspace-open", rootPath);
  },
  sendMessage(input: ChatSendMessageInput) {
    return ipcRenderer.invoke("paopao:chat-send-message", input);
  },
  listTasks(input: TaskListInput) {
    return ipcRenderer.invoke("paopao:task-list", input);
  },
  getTaskDetail(input: TaskDetailInput) {
    return ipcRenderer.invoke("paopao:task-detail", input);
  },
  resumeTask(input: TaskResumeInput) {
    return ipcRenderer.invoke("paopao:task-resume", input);
  },
  retryTask(input: TaskRetryInput) {
    return ipcRenderer.invoke("paopao:task-retry", input);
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
