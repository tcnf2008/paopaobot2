import { contextBridge, ipcRenderer } from "electron";
import type {
  ChatSendMessageInput,
  DesktopApi,
  RuntimeEvent,
  TaskDetailInput,
  TaskListInput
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

contextBridge.exposeInMainWorld("paopao", api);
