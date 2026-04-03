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

export type SessionStatus = "idle" | "running" | "waiting_user" | "error";

export type SessionSnapshot = {
  id: string;
  workspaceId: string;
  title: string;
  status: SessionStatus;
  parentSessionId: string | null;
  lastMessageAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TranscriptMessageRole = "user" | "assistant" | "system" | "tool";

export type TranscriptMessageKind =
  | "text"
  | "tool_use"
  | "tool_result"
  | "status"
  | "error";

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

export type OpenWorkspaceResult = {
  workspace: WorkspaceSnapshot;
  session: SessionSnapshot;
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

export type ContinueSessionInput = {
  workspaceId: string;
  sessionId: string;
  content: string;
};

export type ContinueSessionResult = SendMessageResult;

export type RuntimeEvent =
  | {
      eventId: string;
      eventType: "workspace.updated";
      workspaceId: string;
      occurredAt: string;
      payload: {
        workspace: WorkspaceSnapshot;
        session: SessionSnapshot;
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
      eventType: "session.message.created";
      workspaceId: string;
      occurredAt: string;
      payload: {
        sessionId: string;
        message: TranscriptMessageSnapshot;
      };
    };

export interface DesktopApi {
  openWorkspace(rootPath?: string): Promise<OpenWorkspaceResult | null>;
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>;
  continueSession(input: ContinueSessionInput): Promise<ContinueSessionResult>;
  onRuntimeEvent(listener: (event: RuntimeEvent) => void): () => void;
}
