export type TaskStatus =
  | "draft"
  | "planned"
  | "queued"
  | "running"
  | "waiting_user"
  | "blocked"
  | "succeeded"
  | "failed"
  | "cancelled";

export type TaskUiStatus =
  | "待开始"
  | "运行中"
  | "待关注"
  | "已完成"
  | "失败"
  | "已取消";

export type ExecutionMode = "interactive" | "background";
export type TriggerSource =
  | "conversation"
  | "manual"
  | "schedule"
  | "event"
  | "retry"
  | "system";

export type AttentionReason =
  | "user_input_required"
  | "blocked_dependency"
  | "approval_required";

export type HarnessPhase =
  | "context_loading"
  | "model_turn"
  | "executing"
  | "validating"
  | "persisting"
  | "waiting_user"
  | "blocked"
  | "completed";

export type MessageRole = "user" | "assistant" | "system" | "tool";
export type MessageType = "text" | "event" | "tool_use" | "tool_result" | "summary";

export type TaskStepKind =
  | "context"
  | "safety"
  | "assistant_turn"
  | "tool"
  | "agent"
  | "verification"
  | "memory"
  | "retry"
  | "user_wait"
  | "commit";

export type TaskStepStatus = "pending" | "running" | "succeeded" | "failed" | "skipped";
export type TaskRunStatus = "running" | "suspended" | "succeeded" | "failed" | "cancelled";
export type ToolInvocationStatus = "running" | "succeeded" | "failed" | "cancelled";
export type ToolName =
  | "Read"
  | "Edit"
  | "Write"
  | "Bash"
  | "Grep"
  | "Glob"
  | "WebFetch"
  | "WebSearch";
export type ArtifactKind =
  | "diff"
  | "file"
  | "screenshot"
  | "web_extract"
  | "report"
  | "log"
  | "tool_result"
  | "transcript";

export interface WorkspaceSnapshot {
  id: string;
  name: string;
  rootPath: string;
  lastOpenedAt: string | null;
}

export interface ConversationSnapshot {
  id: string;
  workspaceId: string;
  title: string;
  startedAt: string;
  lastMessageAt: string | null;
}

export interface ConversationMessageSnapshot {
  id: string;
  conversationId: string;
  taskId: string | null;
  sequenceNo: number;
  role: MessageRole;
  messageType: MessageType;
  contentText: string;
  contentJson?: Record<string, unknown> | null;
  createdAt: string;
}

export interface TaskSummary {
  id: string;
  workspaceId: string;
  conversationId: string | null;
  title: string;
  goal: string;
  status: TaskStatus;
  executionMode: ExecutionMode;
  triggerSource: TriggerSource;
  assigneeAgent: string;
  harnessPhase: HarnessPhase | null;
  attentionReason: AttentionReason | null;
  latestRunId: string | null;
  outputSummary: string | null;
  errorSummary: string | null;
  updatedAt: string;
}

export interface TaskRunSnapshot {
  id: string;
  taskId: string;
  attemptNo: number;
  status: TaskRunStatus;
  harnessPhase: HarnessPhase | null;
  attentionReason: AttentionReason | null;
  retryCount: number;
  maxRetries: number | null;
  checkpointedAt: string | null;
  resumedFromCheckpoint: boolean;
  startedAt: string;
  endedAt: string | null;
}

export interface TaskStepSnapshot {
  id: string;
  taskId: string;
  taskRunId: string;
  stepIndex: number;
  kind: TaskStepKind;
  title: string;
  status: TaskStepStatus;
  outputPreview: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface ArtifactSnapshot {
  id: string;
  taskId: string;
  taskRunId: string | null;
  kind: ArtifactKind;
  title: string;
  mimeType: string | null;
  sizeBytes: number | null;
  createdAt: string;
}

export interface ToolInvocationSnapshot {
  id: string;
  toolUseId: string;
  taskId: string;
  taskRunId: string;
  stepId: string | null;
  toolName: ToolName;
  status: ToolInvocationStatus;
  inputSummary: string;
  outputPreview: string | null;
  outputArtifactId: string | null;
  errorText: string | null;
  durationMs: number | null;
  startedAt: string;
  endedAt: string | null;
}

export interface TaskDetailSnapshot {
  task: TaskSummary;
  runs: TaskRunSnapshot[];
  steps: TaskStepSnapshot[];
  tools: ToolInvocationSnapshot[];
  artifacts: ArtifactSnapshot[];
}

export interface OpenWorkspaceResult {
  workspace: WorkspaceSnapshot;
  conversation: ConversationSnapshot;
  messages: ConversationMessageSnapshot[];
  tasks: TaskSummary[];
}

export interface ChatSendMessageInput {
  workspaceId: string;
  conversationId: string;
  content: string;
}

export interface ChatSendMessageResult {
  message: ConversationMessageSnapshot;
  task: TaskSummary;
}

export interface TaskListInput {
  workspaceId: string;
}

export interface TaskDetailInput {
  taskId: string;
}

export interface TaskResumeInput {
  taskId: string;
  userInput?: string;
}

export interface TaskRetryInput {
  taskId: string;
}

export interface TaskCommandResult {
  taskId: string;
  taskRunId: string;
}

export type RuntimeEvent =
  | {
      eventId: string;
      eventType: "workspace.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        workspace: WorkspaceSnapshot;
        conversation: ConversationSnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "conversation.message.created";
      workspaceId: string;
      occurredAt: string;
      payload: {
        message: ConversationMessageSnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "task.created" | "task.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        task: TaskSummary;
      };
    }
  | {
      eventId: string;
      eventType: "task.run.created" | "task.run.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        taskRun: TaskRunSnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "task.step.created" | "task.step.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        step: TaskStepSnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "task.attention.required";
      workspaceId: string;
      occurredAt: string;
      payload: {
        task: TaskSummary;
        taskRun: TaskRunSnapshot;
        message: string;
      };
    }
  | {
      eventId: string;
      eventType: "artifact.created";
      workspaceId: string;
      occurredAt: string;
      payload: {
        artifact: ArtifactSnapshot;
      };
    };

export interface DesktopApi {
  openWorkspace(rootPath?: string): Promise<OpenWorkspaceResult | null>;
  sendMessage(input: ChatSendMessageInput): Promise<ChatSendMessageResult>;
  listTasks(input: TaskListInput): Promise<TaskSummary[]>;
  getTaskDetail(input: TaskDetailInput): Promise<TaskDetailSnapshot>;
  resumeTask(input: TaskResumeInput): Promise<TaskCommandResult>;
  retryTask(input: TaskRetryInput): Promise<TaskCommandResult>;
  onRuntimeEvent(listener: (event: RuntimeEvent) => void): () => void;
}

export function toTaskUiStatus(status: TaskStatus): TaskUiStatus {
  if (status === "running") {
    return "运行中";
  }

  if (status === "waiting_user" || status === "blocked") {
    return "待关注";
  }

  if (status === "succeeded") {
    return "已完成";
  }

  if (status === "failed") {
    return "失败";
  }

  if (status === "cancelled") {
    return "已取消";
  }

  return "待开始";
}
