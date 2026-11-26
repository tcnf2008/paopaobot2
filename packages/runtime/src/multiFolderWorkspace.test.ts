import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPaopaoRuntime } from "./index.ts";
import { GlobTool } from "./tooling/tools/GlobTool.ts";
import { GrepTool } from "./tooling/tools/GrepTool.ts";
import { ModelGateway } from "./model/gateway.ts";
import type { QueryTurnProviderRequest, QueryTurnDecision, QueryTurnProviderEvent } from "./model/types.ts";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000
): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition.");
    }
    await wait(25);
  }
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class TestScriptedGateway extends ModelGateway {
  constructor(
    private readonly responder: (input: QueryTurnProviderRequest) => Promise<QueryTurnDecision> | QueryTurnDecision
  ) {
    super();
  }

  override get hasQueryTurn(): boolean {
    return true;
  }

  override async *streamQueryTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    const decision = await this.responder(input);
    yield {
      type: "decision",
      decision
    };
  }
}

const mockAppSettings = {
  accessPermission: "workspace_only" as const,
  models: [],
  defaultModelId: null,
  lastUsedModelId: null,
  lastUsedThinkingEffort: null,
  llmBaseUrl: "",
  llmApiKey: "",
  llmModel: "",
  llmContextWindowTokens: 128_000,
  llmMaxOutputTokens: 8_192,
  maxToolIterations: 1_000,
  isTaskPanelCollapsed: false
};

test("multi-folder workspace: create, add, remove, setDefaultFolder and rename", () => {
  const dataRoot = createTempDir("paopao-data-mf-");
  const folderA = createTempDir("paopao-folder-a-");
  const folderB = createTempDir("paopao-folder-b-");
  const folderC = createTempDir("paopao-folder-c-");

  const runtime = createPaopaoRuntime({ dataRoot });

  // 1. 创建拥有两个文件夹的工作区
  const createdApp = runtime.createWorkspaceForApp({
    name: "Fullstack App",
    folders: [
      { name: "Frontend", path: folderA },
      { name: "Backend", path: folderB }
    ]
  });

  const ws = createdApp.sidebar.groups.map((g) => g.workspace).find((w) => w.name === "Fullstack App");
  assert.ok(ws, "Workspace should be created");
  assert.equal(ws.folders.length, 2);
  assert.equal(ws.folders[0].name, "Frontend");
  assert.equal(ws.folders[1].name, "Backend");
  assert.equal(ws.folders[0].isDefaultCwd, true);
  assert.equal(ws.defaultFolderId, ws.folders[0].id);

  // 2. 添加第三个文件夹
  const updatedAppWithC = runtime.addWorkspaceFoldersForApp({
    workspaceId: ws.id,
    folderPaths: [folderC]
  });
  const wsWithC = updatedAppWithC.sidebar.groups.map((g) => g.workspace).find((w) => w.id === ws.id);
  assert.ok(wsWithC);
  assert.equal(wsWithC.folders.length, 3);
  const folderCEntry = wsWithC.folders.find((f) => f.path === path.resolve(folderC));
  assert.ok(folderCEntry);

  // 3. 将 folderC 设为默认文件夹
  const updatedAppDefault = runtime.setWorkspaceDefaultFolderForApp({
    workspaceId: ws.id,
    folderId: folderCEntry.id
  });
  const wsDefault = updatedAppDefault.sidebar.groups.map((g) => g.workspace).find((w) => w.id === ws.id);
  assert.ok(wsDefault);
  assert.equal(wsDefault.defaultFolderId, folderCEntry.id);
  assert.equal(wsDefault.folders.find((f) => f.id === folderCEntry.id)?.isDefaultCwd, true);
  assert.equal(wsDefault.folders.find((f) => f.id !== folderCEntry.id)?.isDefaultCwd, false);

  // 4. 重命名工作区
  const updatedAppRename = runtime.renameWorkspaceForApp({
    workspaceId: ws.id,
    name: "Enterprise Monorepo"
  });
  const wsRenamed = updatedAppRename.sidebar.groups.map((g) => g.workspace).find((w) => w.id === ws.id);
  assert.ok(wsRenamed);
  assert.equal(wsRenamed.name, "Enterprise Monorepo");

  // 5. 移除第一个文件夹 (folderA)
  const folderAId = ws.folders[0].id;
  const updatedAppRemove = runtime.removeWorkspaceFolderForApp({
    workspaceId: ws.id,
    folderId: folderAId
  });
  const wsRemoved = updatedAppRemove.sidebar.groups.map((g) => g.workspace).find((w) => w.id === ws.id);
  assert.ok(wsRemoved);
  assert.equal(wsRemoved.folders.length, 2);
  assert.ok(!wsRemoved.folders.some((f) => f.id === folderAId));
});

test("multi-folder workspace: GlobTool searches across all workspace roots when path is omitted", async () => {
  const folderFrontend = createTempDir("paopao-fe-");
  const folderBackend = createTempDir("paopao-be-");

  fs.writeFileSync(path.join(folderFrontend, "App.tsx"), "export const App = () => null;");
  fs.writeFileSync(path.join(folderBackend, "server.ts"), "export const server = {};");

  const context: any = {
    workspaceRoot: folderFrontend,
    workspaceRoots: [folderFrontend, folderBackend],
    accessPermission: "workspace_only",
    allowedRoots: [folderFrontend, folderBackend],
    appSettings: mockAppSettings
  };

  const input = GlobTool.normalizeInput({ pattern: "**/*.{ts,tsx}" }, context);
  const result = await GlobTool.execute(input, context);

  assert.ok(result.rawOutputText.includes("App.tsx"));
  assert.ok(result.rawOutputText.includes("server.ts"));
});

test("multi-folder workspace: GrepTool searches across all workspace roots when path is omitted", async () => {
  const folderFrontend = createTempDir("paopao-fe-grep-");
  const folderBackend = createTempDir("paopao-be-grep-");

  fs.writeFileSync(path.join(folderFrontend, "ClientService.ts"), "export class ClientService { doRequest() {} }");
  fs.writeFileSync(path.join(folderBackend, "ApiHandler.ts"), "export class ApiHandler { handleRequest() {} }");

  const context: any = {
    workspaceRoot: folderFrontend,
    workspaceRoots: [folderFrontend, folderBackend],
    accessPermission: "workspace_only",
    allowedRoots: [folderFrontend, folderBackend],
    appSettings: mockAppSettings
  };

  const input = GrepTool.normalizeInput({ pattern: "Request" }, context);
  const result = await GrepTool.execute(input, context);

  assert.ok(result.rawOutputText.includes("ClientService.ts"));
  assert.ok(result.rawOutputText.includes("ApiHandler.ts"));
});

test("multi-folder workspace: empty folder workspace lifecycle does not throw", () => {
  const dataRoot = createTempDir("paopao-empty-ws-");
  const runtime = createPaopaoRuntime({ dataRoot });

  // 1. 创建零文件夹的纯逻辑工作区
  const createdApp = runtime.createWorkspaceForApp({
    name: "Empty Workspace",
    folders: []
  });
  const ws = createdApp.sidebar.groups.map((g) => g.workspace).find((w) => w.name === "Empty Workspace");
  assert.ok(ws);
  assert.equal(ws.folders.length, 0);

  // 2. 为该空工作区创建会话
  const sessionApp = runtime.createSessionForApp({
    workspaceId: ws.id,
    title: "Session in empty workspace"
  });
  const session = sessionApp.sidebar.groups
    .find((g) => g.workspace.id === ws.id)
    ?.sessions.find((s) => s.title === "Session in empty workspace");
  assert.ok(session);

  // 3. 重命名会话
  const renamedApp = runtime.renameSessionForApp({
    workspaceId: ws.id,
    sessionId: session.id,
    title: "Renamed Session"
  });
  const renamedSession = renamedApp.sidebar.groups
    .find((g) => g.workspace.id === ws.id)
    ?.sessions.find((s) => s.id === session.id);
  assert.equal(renamedSession?.title, "Renamed Session");

  // 4. 删除会话
  const deletedApp = runtime.deleteSessionForApp({
    workspaceId: ws.id,
    sessionId: session.id
  });
  assert.ok(deletedApp);
});

test("multi-folder workspace: sendMessage, tool execution across folders, switching default cwd preserves history", async () => {
  const dataRoot = createTempDir("paopao-data-e2e-");
  const folderFrontend = createTempDir("paopao-fe-e2e-");
  const folderBackend = createTempDir("paopao-be-e2e-");

  fs.writeFileSync(path.join(folderFrontend, "index.html"), "<html>Frontend</html>");
  fs.writeFileSync(path.join(folderBackend, "api.json"), '{"status": "ok"}');

  let mainTurnCount = 0;
  let session: any = null;
  const gateway = new TestScriptedGateway((input) => {
    // 忽略后台 memory extraction 子代理的调用
    if (input.sessionId && input.sessionId !== session?.id) {
      return {
        plan: null,
        turnLabel: "memory-extraction-stop",
        finishReason: "stop",
        assistantText: "No memories to extract.",
        toolCallId: null,
        trace: {
          request: {} as any,
          response: {
            finishReason: "stop",
            assistantText: "No memories to extract.",
            selectedToolName: null,
            selectedArgumentsJson: null,
            streamed: false
          }
        }
      };
    }

    mainTurnCount += 1;
    if (mainTurnCount === 1) {
      // 模拟大模型根据 prompt 跨目录调用 Read 工具读取后端 api.json
      return {
        plan: {
          toolName: "Read",
          input: { file_path: path.join(folderBackend, "api.json") },
          inputJson: JSON.stringify({ file_path: path.join(folderBackend, "api.json") }),
          inputSummary: "Read api.json",
          stepTitle: "Read api.json"
        },
        turnLabel: "read-backend-file",
        finishReason: "tool_use",
        assistantText: "Reading backend file...",
        toolCallId: "call_read_1",
        trace: {
          request: {} as any,
          response: {
            finishReason: "tool_use",
            assistantText: "Reading backend file...",
            selectedToolName: "Read",
            selectedArgumentsJson: JSON.stringify({ file_path: path.join(folderBackend, "api.json") }),
            streamed: false
          }
        }
      };
    }

    return {
      plan: null,
      turnLabel: "final-response",
      finishReason: "stop",
      assistantText: "Backend status is ok.",
      toolCallId: null,
      trace: {
        request: {} as any,
        response: {
          finishReason: "stop",
          assistantText: "Backend status is ok.",
          selectedToolName: null,
          selectedArgumentsJson: null,
          streamed: false
        }
      }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });

  const createdApp = runtime.createWorkspaceForApp({
    name: "Fullstack App",
    folders: [
      { name: "Frontend", path: folderFrontend },
      { name: "Backend", path: folderBackend }
    ]
  });

  const ws = createdApp.sidebar.groups.map((g) => g.workspace).find((w) => w.name === "Fullstack App");
  assert.ok(ws);
  const frontendFolder = ws.folders.find((f) => f.path === path.resolve(folderFrontend));
  const backendFolder = ws.folders.find((f) => f.path === path.resolve(folderBackend));
  assert.ok(frontendFolder);
  assert.ok(backendFolder);

  // 1. 测试 listWorkspaceDirectoryForApp 多目录概览
  const rootListing = await runtime.listWorkspaceDirectoryForApp({ workspaceId: ws.id });
  assert.equal(rootListing.entries.length, 2);
  assert.ok(rootListing.entries.some((e) => e.name === "Frontend" && e.isDirectory));
  assert.ok(rootListing.entries.some((e) => e.name === "Backend" && e.isDirectory));

  // 2. 访问 Backend 子文件夹内容（验证跨根安全校验放行）
  const backendListing = await runtime.listWorkspaceDirectoryForApp({
    workspaceId: ws.id,
    dirPath: folderBackend
  });
  assert.ok(backendListing.entries.some((e) => e.name === "api.json"));

  // 3. 创建会话并在多文件夹工作区运行完整的 Agent QueryLoop
  const sessionApp = runtime.createSessionForApp({
    workspaceId: ws.id,
    title: "E2E Session"
  });
  session = sessionApp.sidebar.groups
    .find((g) => g.workspace.id === ws.id)
    ?.sessions.find((s) => s.title === "E2E Session");
  assert.ok(session);

  // 发送消息并等待模型工具执行完成
  const sendResult = await runtime.sendMessage({
    workspaceId: ws.id,
    sessionId: session.id,
    content: "Inspect the backend status"
  });
  await waitFor(async () => {
    const app = runtime.bootstrapApp();
    const currentSession = app.sidebar.groups
      .find((g) => g.workspace.id === ws.id)
      ?.sessions.find((s) => s.id === session.id);
    return currentSession?.status === "idle";
  });
  assert.equal(sendResult.message.contentText, "Inspect the backend status");
  assert.equal(mainTurnCount, 2, "Should have executed 2 model turns (tool_use then stop)");

  // 4. 切换默认工作目录至 Backend（验证切换默认根后历史不能丢失）
  const updatedApp = runtime.setWorkspaceDefaultFolderForApp({
    workspaceId: ws.id,
    folderId: backendFolder.id
  });

  const wsAfterSwitch = updatedApp.sidebar.groups.map((g) => g.workspace).find((w) => w.id === ws.id);
  assert.ok(wsAfterSwitch);
  assert.equal(wsAfterSwitch.defaultFolderId, backendFolder.id);

  // 确认在切换默认目录后，会话及消息历史依然可查且不丢失
  const appAfterSwitch = runtime.bootstrapApp();
  const wsFromBootstrap = appAfterSwitch.sidebar.groups.find((g) => g.workspace.id === ws.id)?.workspace;
  assert.ok(wsFromBootstrap);
  assert.equal(wsFromBootstrap.defaultFolderId, backendFolder.id);
  assert.ok(
    appAfterSwitch.messages.some((m) => m.contentText === "Inspect the backend status"),
    "Messages must remain readable by workspace.id after switching default folder"
  );

  // 再次发送消息，验证历史继续累加且冷启动重建后消息仍完整保留
  const sendResult2 = await runtime.sendMessage({
    workspaceId: ws.id,
    sessionId: session.id,
    content: "Second message after default cwd switched"
  });
  await waitFor(async () => {
    const app = runtime.bootstrapApp();
    const currentSession = app.sidebar.groups
      .find((g) => g.workspace.id === ws.id)
      ?.sessions.find((s) => s.id === session.id);
    return currentSession?.status === "idle";
  });
  assert.equal(sendResult2.message.contentText, "Second message after default cwd switched");

  const coldRuntime = createPaopaoRuntime({ dataRoot });
  const coldApp = coldRuntime.bootstrapApp();
  assert.ok(
    coldApp.messages.some((m) => m.contentText === "Inspect the backend status"),
    "First message must survive cold restart in multi-folder workspace"
  );
  assert.ok(
    coldApp.messages.some((m) => m.contentText === "Second message after default cwd switched"),
    "Second message must survive cold restart after switching default cwd"
  );
});

test("multi-folder workspace: sidechain explorer permission enforcement and multi-tool skip deduplication", async () => {
  const dataRoot = createTempDir("paopao-data-phase12-");
  const folderA = createTempDir("paopao-phase12-a-");
  const folderB = createTempDir("paopao-phase12-b-");
  const forbiddenFile = path.join(folderA, "should-not-exist.txt");
  const missingFile = path.join(folderA, "missing.txt");
  const existingFile = path.join(folderB, "ok.txt");
  fs.writeFileSync(existingFile, "ok content");

  let parentTurn = 0;
  let childTurn = 0;
  let observedToolNotAllowed = false;

  const gateway = new TestScriptedGateway((input) => {
    const isSidechain = input.prompt.systemPrompt.includes("Session 类型：sidechain");
    if (isSidechain) {
      childTurn += 1;
      if (childTurn === 1) {
        return {
          plan: {
            toolName: "Write",
            input: { file_path: forbiddenFile, content: "hacked" },
            inputJson: JSON.stringify({ file_path: forbiddenFile, content: "hacked" }),
            inputSummary: forbiddenFile,
            stepTitle: "Write file"
          },
          turnLabel: "child-attempt-write",
          finishReason: "tool_calls",
          assistantText: null,
          toolCallId: "child_write_1",
          trace: { request: {} as any, response: {} as any }
        };
      }
      const hasNotAllowed = input.prompt.queryMessages.some(
        (m) => m.role === "tool" && m.content.includes("not available to explorer agents")
      );
      if (hasNotAllowed) {
        observedToolNotAllowed = true;
      }
      return {
        plan: null,
        turnLabel: "child-done",
        finishReason: "stop",
        assistantText: hasNotAllowed ? "Blocked as expected" : "Unexpectedly allowed",
        toolCallId: null,
        trace: { request: {} as any, response: {} as any }
      };
    }

    parentTurn += 1;
    if (parentTurn === 1) {
      // 同轮发起两个顺序工具：第 1 个 Write 到不存在目录的 Read（报错），第 2 个 Write 被跳过；
      // 同时验证不会重复落盘 tool_use
      return {
        plan: {
          toolName: "Edit",
          input: { file_path: missingFile, old_string: "a", new_string: "b" },
          inputJson: JSON.stringify({ file_path: missingFile, old_string: "a", new_string: "b" }),
          inputSummary: missingFile,
          stepTitle: "Edit missing"
        },
        plans: [
          {
            toolName: "Edit",
            input: { file_path: missingFile, old_string: "a", new_string: "b" },
            inputJson: JSON.stringify({ file_path: missingFile, old_string: "a", new_string: "b" }),
            inputSummary: missingFile,
            stepTitle: "Edit missing"
          },
          {
            toolName: "Read",
            input: { file_path: existingFile },
            inputJson: JSON.stringify({ file_path: existingFile }),
            inputSummary: existingFile,
            stepTitle: "Read existing"
          }
        ],
        toolCalls: [
          {
            id: "call_edit_fail",
            name: "Edit",
            argumentsJson: JSON.stringify({ file_path: missingFile, old_string: "a", new_string: "b" })
          },
          {
            id: "call_read_skipped",
            name: "Read",
            argumentsJson: JSON.stringify({ file_path: existingFile })
          }
        ],
        turnLabel: "parent-multi-tool-fail",
        finishReason: "tool_calls",
        assistantText: null,
        toolCallId: "call_edit_fail",
        trace: { request: {} as any, response: {} as any }
      };
    }

    if (parentTurn === 2) {
      // 委派只读 explorer 子代理，验证多文件夹工作区下 workspace.id 存储寻址一致，权限不被放宽
      return {
        plan: {
          toolName: "Subagent",
          input: {
            prompt: "Try writing a file",
            agent_type: "explorer",
            context_mode: "none",
            execution_mode: "sync"
          },
          inputJson: JSON.stringify({
            prompt: "Try writing a file",
            agent_type: "explorer",
            context_mode: "none",
            execution_mode: "sync"
          }),
          inputSummary: "explorer",
          stepTitle: "Spawn explorer"
        },
        turnLabel: "parent-spawn-explorer",
        finishReason: "tool_calls",
        assistantText: null,
        toolCallId: "call_subagent_1",
        trace: { request: {} as any, response: {} as any }
      };
    }

    return {
      plan: null,
      turnLabel: "parent-done",
      finishReason: "stop",
      assistantText: "All checks completed.",
      toolCallId: null,
      trace: { request: {} as any, response: {} as any }
    };
  });

  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const createdApp = runtime.createWorkspaceForApp({
    name: "Phase12 Workspace",
    folders: [
      { name: "FolderA", path: folderA },
      { name: "FolderB", path: folderB }
    ]
  });
  const ws = createdApp.sidebar.groups.map((g) => g.workspace).find((w) => w.name === "Phase12 Workspace")!;
  const session = createdApp.session!;

  await runtime.sendMessage({
    workspaceId: ws.id,
    sessionId: session.id,
    content: "Run multi-tool and subagent checks"
  });

  await waitFor(async () => {
    const app = runtime.bootstrapApp();
    const currentSession = app.sidebar.groups
      .find((g) => g.workspace.id === ws.id)
      ?.sessions.find((s) => s.id === session.id);
    return currentSession?.status === "idle";
  });

  const finalApp = runtime.bootstrapApp();
  const skippedToolUses = finalApp.messages.filter(
    (m) => m.kind === "tool_use" && (m.metadata?.toolCallId ?? m.contentJson?.toolCallId) === "call_read_skipped"
  );
  assert.equal(skippedToolUses.length, 1, "Skipped tool execution must NOT append a duplicate tool_use message");
  assert.equal(fs.existsSync(forbiddenFile), false, "Explorer sidechain must not be allowed to write files");
  assert.equal(observedToolNotAllowed, true, "Explorer sidechain should receive tool_not_allowed error");
});
