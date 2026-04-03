import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { config as loadDotenv } from "dotenv";
import type {
  ContinueSessionInput,
  ContinueSessionResult,
  OpenWorkspaceResult,
  RuntimeEvent,
  SendMessageInput,
  SendMessageResult,
  SessionSnapshot,
  TranscriptMessageSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import { createAppLogger } from "./logging/logger.ts";
import { ModelGateway, type ModelGatewayOptions } from "./model/gateway.ts";
import { QueryLoop } from "./session/QueryLoop.ts";
import { SessionStore } from "./persistence/SessionStore.ts";
import { TranscriptStore } from "./persistence/TranscriptStore.ts";
import type { Logger } from "pino";

type RuntimeOptions = {
  repoRoot?: string;
  dataRoot?: string;
  llm?: ModelGatewayOptions["llm"];
};

const APP_DIR_NAME = ".paopao";

function nowIso(): string {
  return new Date().toISOString();
}

function createId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function workspaceIdFromRoot(rootPath: string): string {
  return `ws_${createHash("sha1").update(rootPath).digest("hex").slice(0, 16)}`;
}

function loadRuntimeEnv(repoRoot?: string): void {
  const envPath = path.join(repoRoot ?? process.cwd(), ".env");
  if (!fs.existsSync(envPath)) {
    return;
  }

  loadDotenv({
    path: envPath,
    override: false
  });
}

export class PaopaoRuntime {
  private readonly events = new EventEmitter();

  private readonly dataRoot: string;

  private readonly logger: Logger;

  private readonly modelGateway: ModelGateway;

  private readonly sessionStore: SessionStore;

  private readonly transcriptStore: TranscriptStore;

  private readonly queryLoop: QueryLoop;

  private readonly workspaceRoots = new Map<string, string>();

  private readonly runningSessions = new Set<string>();

  constructor(options: RuntimeOptions = {}) {
    loadRuntimeEnv(options.repoRoot);
    this.dataRoot = path.resolve(options.dataRoot ?? path.join(os.homedir(), APP_DIR_NAME));
    fs.mkdirSync(this.dataRoot, { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "logs"), { recursive: true });
    fs.mkdirSync(path.join(this.dataRoot, "workspaces"), { recursive: true });

    this.logger = createAppLogger({
      dataRoot: this.dataRoot,
      name: "paopaobot-runtime"
    }).child({ scope: "runtime" });
    this.modelGateway = new ModelGateway({ llm: options.llm });
    this.sessionStore = new SessionStore({
      dataRoot: this.dataRoot,
      createId,
      nowIso,
      workspaceIdFromRoot
    });
    this.transcriptStore = new TranscriptStore({
      dataRoot: this.dataRoot,
      createId,
      nowIso,
      workspaceIdFromRoot
    });
    this.queryLoop = new QueryLoop({
      modelGateway: this.modelGateway,
      transcriptStore: this.transcriptStore,
      sessionStore: this.sessionStore,
      logger: this.logger.child({ component: "query-loop" }),
      onSessionUpdated: (workspaceId, session) => {
        this.emitEvent({
          eventType: "session.updated",
          workspaceId,
          payload: { session }
        });
      },
      onMessageCreated: (workspaceId, sessionId, message) => {
        this.emitEvent({
          eventType: "session.message.created",
          workspaceId,
          payload: { sessionId, message }
        });
      }
    });

    this.logger.info({ dataRoot: this.dataRoot }, "Runtime initialized");
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.events.on("runtime-event", listener);
    return () => {
      this.events.off("runtime-event", listener);
    };
  }

  openWorkspace(rootPath: string): OpenWorkspaceResult {
    const normalizedRootPath = path.resolve(rootPath);
    const workspace = this.sessionStore.upsertWorkspace(normalizedRootPath);
    const session = this.sessionStore.getOrCreateLatestSession(workspace);
    const messages = this.transcriptStore.listMessages(workspace.rootPath, session.id);

    this.workspaceRoots.set(workspace.id, workspace.rootPath);
    this.emitEvent({
      eventType: "workspace.updated",
      workspaceId: workspace.id,
      payload: {
        workspace,
        session
      }
    });

    return {
      workspace,
      session,
      messages
    };
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    return this.appendUserMessageAndRun(input);
  }

  async continueSession(input: ContinueSessionInput): Promise<ContinueSessionResult> {
    return this.appendUserMessageAndRun(input);
  }

  private async appendUserMessageAndRun(input: {
    workspaceId: string;
    sessionId: string;
    content: string;
  }): Promise<SendMessageResult> {
    const content = input.content.trim();
    if (!content) {
      throw new Error("Message content is required.");
    }

    const workspaceRoot = this.workspaceRoots.get(input.workspaceId);
    if (!workspaceRoot) {
      throw new Error("Workspace is not open.");
    }

    if (this.runningSessions.has(input.sessionId)) {
      throw new Error("The session is still running. Wait for the current turn to finish.");
    }

    const session = this.sessionStore.getSession(workspaceRoot, input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }

    const queuedSession = this.sessionStore.updateSession(workspaceRoot, input.sessionId, {
      status: "running"
    });
    this.emitEvent({
      eventType: "session.updated",
      workspaceId: input.workspaceId,
      payload: { session: queuedSession }
    });

    const message = this.transcriptStore.appendMessage(workspaceRoot, input.sessionId, {
      role: "user",
      kind: "text",
      contentText: content
    });
    this.sessionStore.updateSession(workspaceRoot, input.sessionId, {
      lastMessageAt: message.createdAt
    });
    this.emitEvent({
      eventType: "session.message.created",
      workspaceId: input.workspaceId,
      payload: {
        sessionId: input.sessionId,
        message
      }
    });

    this.runningSessions.add(input.sessionId);
    void this.queryLoop
      .run({
        workspace: {
          id: input.workspaceId,
          name: path.basename(workspaceRoot),
          rootPath: workspaceRoot,
          lastOpenedAt: nowIso()
        },
        sessionId: input.sessionId,
        initialUserPrompt: content
      })
      .finally(() => {
        this.runningSessions.delete(input.sessionId);
      });

    return {
      session: queuedSession,
      message
    };
  }

  private emitEvent(event: Omit<RuntimeEvent, "eventId" | "occurredAt">): void {
    const runtimeEvent = {
      ...event,
      eventId: createId("evt"),
      occurredAt: nowIso()
    } as RuntimeEvent;

    this.events.emit("runtime-event", runtimeEvent);
  }
}

export function createPaopaoRuntime(options?: RuntimeOptions): PaopaoRuntime {
  return new PaopaoRuntime(options);
}
