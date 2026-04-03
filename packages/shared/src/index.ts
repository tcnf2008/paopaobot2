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

export type WorkspaceSnapshot = {
  id: string;
  name: string;
  rootPath: string;
  lastOpenedAt: string | null;
};

export type SessionStatus = "idle" | "running" | "waiting_user" | "compacting" | "error";

export type SessionSnapshot = {
  id: string;
  workspaceId: string;
  title: string;
  status: SessionStatus;
  parentSessionId: string | null;
  lastMessageAt: string | null;
  messageCount: number;
  compactedMessageCount: number;
  createdAt: string;
  updatedAt: string;
};

export type TranscriptMessageRole = "user" | "assistant" | "system" | "tool";

export type TranscriptMessageKind =
  | "text"
  | "tool_use"
  | "tool_result"
  | "status"
  | "error"
  | "summary";

export type TranscriptMessageSnapshot = {
  id: string;
  sessionId: string;
  sequenceNo: number;
  role: TranscriptMessageRole;
  kind: TranscriptMessageKind;
  contentText: string;
  contentJson?: Record<string, unknown> | null;
  createdAt: string;
};

export type SessionCompactionSnapshot = {
  sessionId: string;
  upToSequenceNo: number;
  summaryText: string;
  createdAt: string;
};

export type OpenWorkspaceResult = {
  workspace: WorkspaceSnapshot;
  currentSession: SessionSnapshot;
  sessions: SessionSnapshot[];
  messages: TranscriptMessageSnapshot[];
};

export type SendMessageInput = {
  workspaceId: string;
  sessionId: string;
  content: string;
};

export type SendMessageResult = {
  session: SessionSnapshot;
  message: TranscriptMessageSnapshot;
};

export type ContinueSessionInput = SendMessageInput;

export type ContinueSessionResult = SendMessageResult;

export type CreateSessionInput = {
  workspaceId: string;
  title?: string;
  parentSessionId?: string | null;
};

export type CreateSessionResult = {
  session: SessionSnapshot;
  sessions: SessionSnapshot[];
  messages: TranscriptMessageSnapshot[];
};

export type SelectSessionInput = {
  workspaceId: string;
  sessionId: string;
};

export type SelectSessionResult = {
  session: SessionSnapshot;
  sessions: SessionSnapshot[];
  messages: TranscriptMessageSnapshot[];
};

export type RuntimeStreamDelta =
  | {
      type: "text_delta";
      textDelta: string;
    }
  | {
      type: "tool_call_delta";
      toolCallIndex: number;
      toolCallId: string | null;
      toolName: string | null;
      argumentsDelta: string;
    }
  | {
      type: "completed";
      finishReason: string | null;
    };

export type RuntimeEvent =
  | {
      eventId: string;
      eventType: "workspace.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        workspace: WorkspaceSnapshot;
        currentSession: SessionSnapshot;
        sessions: SessionSnapshot[];
      };
    }
  | {
      eventId: string;
      eventType: "session.created";
      workspaceId: string;
      occurredAt: string;
      payload: {
        session: SessionSnapshot;
        sessions: SessionSnapshot[];
      };
    }
  | {
      eventId: string;
      eventType: "session.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        session: SessionSnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "session.selected";
      workspaceId: string;
      occurredAt: string;
      payload: {
        session: SessionSnapshot;
        sessions: SessionSnapshot[];
        messages: TranscriptMessageSnapshot[];
      };
    }
  | {
      eventId: string;
      eventType: "session.message.created";
      workspaceId: string;
      occurredAt: string;
      payload: {
        sessionId: string;
        message: TranscriptMessageSnapshot;
      };
    }
  | {
      eventId: string;
      eventType: "session.stream.delta";
      workspaceId: string;
      occurredAt: string;
      payload: {
        sessionId: string;
        delta: RuntimeStreamDelta;
      };
    };

export interface DesktopApi {
  openWorkspace(rootPath?: string): Promise<OpenWorkspaceResult | null>;
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>;
  continueSession(input: ContinueSessionInput): Promise<ContinueSessionResult>;
  createSession(input: CreateSessionInput): Promise<CreateSessionResult>;
  selectSession(input: SelectSessionInput): Promise<SelectSessionResult>;
  onRuntimeEvent(listener: (event: RuntimeEvent) => void): () => void;
}
