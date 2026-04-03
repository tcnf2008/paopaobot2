import type {
  AttentionReason,
  ArtifactSnapshot,
  ConversationMessageSnapshot,
  ConversationSnapshot,
  HarnessPhase,
  TaskRunSnapshot,
  TaskRunStatus,
  TaskStepSnapshot,
  TaskSummary,
  ToolInvocationSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import { getToolInputSummary } from "../tooling/registry.ts";

export type ConversationRow = {
  id: string;
  workspace_id: string;
  title: string | null;
  started_at: string;
  last_message_at: string | null;
};

export type MessageRow = {
  id: string;
  conversation_id: string;
  task_id: string | null;
  sequence_no: number;
  role: "user" | "assistant" | "system" | "tool";
  message_type: "text" | "event" | "tool_use" | "tool_result" | "summary";
  content_text: string | null;
  content_json: string | null;
  created_at: string;
};

export type TaskRow = {
  id: string;
  workspace_id: string;
  conversation_id: string | null;
  title: string;
  goal: string;
  status: TaskSummary["status"];
  execution_mode: TaskSummary["executionMode"];
  trigger_source: TaskSummary["triggerSource"];
  assignee_agent: string;
  harness_phase: TaskSummary["harnessPhase"];
  attention_reason: TaskSummary["attentionReason"];
  latest_run_id: string | null;
  output_summary: string | null;
  error_summary: string | null;
  updated_at: string;
};

export type TaskRunRow = {
  id: string;
  task_id: string;
  attempt_no: number;
  status: TaskRunSnapshot["status"];
  harness_phase: TaskRunSnapshot["harnessPhase"];
  attention_reason: TaskRunSnapshot["attentionReason"];
  retry_count: number;
  checkpoint_uri: string | null;
  trigger_payload_json: string | null;
  last_heartbeat_at: string | null;
  started_at: string;
  ended_at: string | null;
};

export type TaskStepRow = {
  id: string;
  task_id: string;
  task_run_id: string;
  step_index: number;
  kind: TaskStepSnapshot["kind"];
  title: string;
  status: TaskStepSnapshot["status"];
  output_json: string | null;
  started_at: string | null;
  ended_at: string | null;
};

export type WorkspaceRow = {
  id: string;
  name: string;
  root_path: string;
  last_opened_at: string | null;
};

export type ToolInvocationRow = {
  id: string;
  tool_use_id: string;
  task_id: string;
  task_run_id: string;
  step_id: string | null;
  tool_name: ToolInvocationSnapshot["toolName"];
  status: ToolInvocationSnapshot["status"];
  input_json: string;
  output_json: string | null;
  output_artifact_id: string | null;
  error_text: string | null;
  duration_ms: number | null;
  started_at: string;
  ended_at: string | null;
};

export type ArtifactListRow = {
  id: string;
  task_id: string;
  task_run_id: string | null;
  kind: ArtifactSnapshot["kind"];
  title: string;
  mime_type: string | null;
  size_bytes: number | null;
  created_at: string;
};

export type TaskExecutionRecordRow = {
  task_id: string;
  workspace_id: string;
  conversation_id: string | null;
  goal: string;
  status: TaskSummary["status"];
  latest_run_id: string | null;
  latest_run_status: TaskRunStatus | null;
  latest_run_phase: HarnessPhase | null;
  latest_run_attention_reason: AttentionReason | null;
  latest_run_checkpoint_uri: string | null;
  latest_run_retry_count: number;
};

function parseOutputPreview(outputJson: string | null): string | null {
  if (!outputJson) {
    return null;
  }

  try {
    const parsed = JSON.parse(outputJson) as { preview?: string; summary?: string };
    return parsed.preview ?? parsed.summary ?? null;
  } catch {
    return null;
  }
}

export function mapWorkspace(row: WorkspaceRow): WorkspaceSnapshot {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.root_path,
    lastOpenedAt: row.last_opened_at
  };
}

export function mapConversation(row: ConversationRow): ConversationSnapshot {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title ?? "New conversation",
    startedAt: row.started_at,
    lastMessageAt: row.last_message_at
  };
}

export function mapMessage(row: MessageRow): ConversationMessageSnapshot {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    sequenceNo: row.sequence_no,
    role: row.role,
    messageType: row.message_type,
    contentText: row.content_text ?? "",
    contentJson: row.content_json ? (JSON.parse(row.content_json) as Record<string, unknown>) : null,
    createdAt: row.created_at
  };
}

export function mapTask(row: TaskRow): TaskSummary {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    conversationId: row.conversation_id,
    title: row.title,
    goal: row.goal,
    status: row.status,
    executionMode: row.execution_mode,
    triggerSource: row.trigger_source,
    assigneeAgent: row.assignee_agent,
    harnessPhase: row.harness_phase,
    attentionReason: row.attention_reason,
    latestRunId: row.latest_run_id,
    outputSummary: row.output_summary,
    errorSummary: row.error_summary,
    updatedAt: row.updated_at
  };
}

export function mapRun(row: TaskRunRow): TaskRunSnapshot {
  let resumedFromCheckpoint = false;
  if (row.trigger_payload_json) {
    try {
      const parsed = JSON.parse(row.trigger_payload_json) as {
        resumedFromCheckpoint?: boolean;
      };
      resumedFromCheckpoint = parsed.resumedFromCheckpoint === true;
    } catch {
      resumedFromCheckpoint = false;
    }
  }

  return {
    id: row.id,
    taskId: row.task_id,
    attemptNo: row.attempt_no,
    status: row.status,
    harnessPhase: row.harness_phase,
    attentionReason: row.attention_reason,
    retryCount: row.retry_count,
    maxRetries: null,
    checkpointedAt: row.checkpoint_uri ? row.last_heartbeat_at : null,
    resumedFromCheckpoint,
    startedAt: row.started_at,
    endedAt: row.ended_at
  };
}

export function mapStep(row: TaskStepRow): TaskStepSnapshot {
  return {
    id: row.id,
    taskId: row.task_id,
    taskRunId: row.task_run_id,
    stepIndex: row.step_index,
    kind: row.kind,
    title: row.title,
    status: row.status,
    outputPreview: parseOutputPreview(row.output_json),
    startedAt: row.started_at,
    endedAt: row.ended_at
  };
}

export function mapToolInvocation(row: ToolInvocationRow): ToolInvocationSnapshot {
  const parsedInput = JSON.parse(row.input_json) as Record<string, unknown>;
  const parsedOutput = row.output_json ? (JSON.parse(row.output_json) as Record<string, unknown>) : null;

  return {
    id: row.id,
    toolUseId: row.tool_use_id,
    taskId: row.task_id,
    taskRunId: row.task_run_id,
    stepId: row.step_id,
    toolName: row.tool_name,
    status: row.status,
    inputSummary: getToolInputSummary(row.tool_name, parsedInput),
    outputPreview:
      parsedOutput && typeof parsedOutput.preview === "string"
        ? parsedOutput.preview
        : parsedOutput && typeof parsedOutput.raw_output_text === "string"
          ? parsedOutput.raw_output_text.slice(0, 512)
          : null,
    outputArtifactId: row.output_artifact_id,
    errorText: row.error_text,
    durationMs: row.duration_ms,
    startedAt: row.started_at,
    endedAt: row.ended_at
  };
}

export function mapArtifact(row: ArtifactListRow): ArtifactSnapshot {
  return {
    id: row.id,
    taskId: row.task_id,
    taskRunId: row.task_run_id,
    kind: row.kind,
    title: row.title,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at
  };
}
