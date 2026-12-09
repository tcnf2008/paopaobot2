import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPaopaoRuntime } from "./index.ts";
import { ModelGateway } from "./model/gateway.ts";
import type { QueryTurnDecision, QueryTurnProviderEvent, QueryTurnProviderRequest } from "./model/types.ts";

class AbortableBlockingGateway extends ModelGateway {
  startedResolve: (() => void) | null = null;
  started = new Promise<void>((resolve) => {
    this.startedResolve = resolve;
  });

  override get hasQueryTurn(): boolean {
    return true;
  }

  override async *streamQueryTurn(
    input: QueryTurnProviderRequest
  ): AsyncGenerator<QueryTurnProviderEvent, void, void> {
    this.startedResolve?.();
    await new Promise<void>((_, reject) => {
      if (input.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const decision = {} as QueryTurnDecision;
    yield { type: "decision", decision };
  }
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getRuntimeInternals(runtime: ReturnType<typeof createPaopaoRuntime>) {
  return runtime as unknown as {
    sessionStore: {
      createSession: (
        workspace: unknown,
        input?: {
          title?: string;
          parentSessionId?: string | null;
          kind?: "primary" | "sidechain";
          sessionOrigin?: "user" | "automation" | "internal";
          taskId?: string | null;
          makeCurrent?: boolean;
        }
      ) => { id: string; title: string };
      getSession: (workspaceRef: string, sessionId: string) => { id: string } | null;
      listSessions: (workspaceRef: string) => Array<{ id: string; title: string }>;
    };
    taskStore: {
      createTask: (
        rootPath: string,
        input: {
          workspaceId: string;
          sessionId: string;
          parentTaskId?: string | null;
          kind: "user_request" | "subagent";
          title: string;
          input: string;
        }
      ) => { id: string };
      updateTask: (
        rootPath: string,
        taskId: string,
        update: { childSessionId?: string | null; status?: "pending" | "running" | "completed" | "failed" | "blocked" }
      ) => { id: string };
      getTask: (rootPath: string, taskId: string) => { id: string; status: string } | null;
    };
    subagentStore: {
      writeMetadata: (
        rootPath: string,
        parentSessionId: string,
        agentId: string,
        metadata: { agentType: string; status: "running" | "completed" | "failed" | "killed" | "abandoned" }
      ) => void;
    };
    runningSessions: Set<string>;
    runningSessionControllers: Map<string, AbortController>;
  };
}

test("deleteSessionForApp cascades deletion to completed memory-extractor and normal sidechain children", () => {
  const dataRoot = createTempDir("paopao-del-cascade-data-");
  const projectDir = createTempDir("paopao-del-cascade-ws-");
  const runtime = createPaopaoRuntime({ dataRoot });
  const internals = getRuntimeInternals(runtime);

  const initialApp = runtime.openWorkspaceForApp(projectDir);
  const workspace = initialApp.workspace!;
  const keepSessionId = initialApp.session!.id;
  const parentApp = runtime.createSessionForApp({ workspaceId: workspace.id, title: "拉取新浪首页" });
  const parentSessionId = parentApp.session!.id;

  const extractorProject = internals.sessionStore.createSession(workspace, {
    title: "Memory extraction: project",
    parentSessionId,
    kind: "sidechain",
    sessionOrigin: "internal",
    makeCurrent: false
  });
  internals.subagentStore.writeMetadata(workspace.id, parentSessionId, extractorProject.id, {
    agentType: "memory-extractor",
    status: "completed"
  });

  const extractorAgent = internals.sessionStore.createSession(workspace, {
    title: "Memory extraction: agent:primary",
    parentSessionId,
    kind: "sidechain",
    sessionOrigin: "internal",
    makeCurrent: false
  });
  internals.subagentStore.writeMetadata(workspace.id, parentSessionId, extractorAgent.id, {
    agentType: "memory-extractor",
    status: "completed"
  });

  const normalChild = internals.sessionStore.createSession(workspace, {
    title: "Explorer child",
    parentSessionId,
    kind: "sidechain",
    sessionOrigin: "user",
    makeCurrent: false
  });
  internals.subagentStore.writeMetadata(workspace.id, parentSessionId, normalChild.id, {
    agentType: "explorer",
    status: "completed"
  });

  const afterDelete = runtime.deleteSessionForApp({
    workspaceId: workspace.id,
    sessionId: parentSessionId
  });

  // 父会话及所有后代子会话均已被物理清理
  assert.equal(internals.sessionStore.getSession(workspace.id, parentSessionId), null);
  assert.equal(internals.sessionStore.getSession(workspace.id, extractorProject.id), null);
  assert.equal(internals.sessionStore.getSession(workspace.id, extractorAgent.id), null);
  assert.equal(internals.sessionStore.getSession(workspace.id, normalChild.id), null);

  // 前端可见列表中不会冒出任何 Memory extraction 或子会话
  const remainingIds = afterDelete.sessions.map((s) => s.id);
  assert.deepEqual(remainingIds, [keepSessionId]);
  assert.equal(afterDelete.session?.id, keepSessionId);
});

test("deleteSessionForApp auto-cancels running internal memory-extractor child and deletes parent without blocking", () => {
  const dataRoot = createTempDir("paopao-del-running-mem-data-");
  const projectDir = createTempDir("paopao-del-running-mem-ws-");
  const runtime = createPaopaoRuntime({ dataRoot });
  const internals = getRuntimeInternals(runtime);

  const initialApp = runtime.openWorkspaceForApp(projectDir);
  const workspace = initialApp.workspace!;
  const keepSessionId = initialApp.session!.id;
  const parentApp = runtime.createSessionForApp({ workspaceId: workspace.id, title: "父会话" });
  const parentSessionId = parentApp.session!.id;

  const task = internals.taskStore.createTask(workspace.id, {
    workspaceId: workspace.id,
    sessionId: parentSessionId,
    kind: "subagent",
    title: "Memory extraction: project",
    input: "extract"
  });
  const extractorChild = internals.sessionStore.createSession(workspace, {
    title: "Memory extraction: project",
    parentSessionId,
    kind: "sidechain",
    sessionOrigin: "internal",
    taskId: task.id,
    makeCurrent: false
  });
  internals.taskStore.updateTask(workspace.id, task.id, {
    childSessionId: extractorChild.id,
    status: "running"
  });
  internals.subagentStore.writeMetadata(workspace.id, parentSessionId, extractorChild.id, {
    agentType: "memory-extractor",
    status: "running"
  });

  // 模拟内部 memory-extractor 子会话正在后台运行
  const controller = new AbortController();
  internals.runningSessions.add(extractorChild.id);
  internals.runningSessionControllers.set(extractorChild.id, controller);

  const afterDelete = runtime.deleteSessionForApp({
    workspaceId: workspace.id,
    sessionId: parentSessionId
  });

  assert.equal(controller.signal.aborted, true, "Running internal memory-extractor should be aborted");
  assert.equal(internals.sessionStore.getSession(workspace.id, parentSessionId), null);
  assert.equal(internals.sessionStore.getSession(workspace.id, extractorChild.id), null);
  assert.equal(internals.taskStore.getTask(workspace.id, task.id), null);
  assert.deepEqual(
    afterDelete.sessions.map((s) => s.id),
    [keepSessionId]
  );
});

test("deleteSessionForApp blocks deletion when a visible user subagent child is still running", () => {
  const dataRoot = createTempDir("paopao-del-running-user-data-");
  const projectDir = createTempDir("paopao-del-running-user-ws-");
  const runtime = createPaopaoRuntime({ dataRoot });
  const internals = getRuntimeInternals(runtime);

  const initialApp = runtime.openWorkspaceForApp(projectDir);
  const workspace = initialApp.workspace!;
  const parentSessionId = initialApp.session!.id;

  const task = internals.taskStore.createTask(workspace.id, {
    workspaceId: workspace.id,
    sessionId: parentSessionId,
    kind: "subagent",
    title: "Explorer analysis",
    input: "inspect repo"
  });
  const visibleChild = internals.sessionStore.createSession(workspace, {
    title: "Explorer analysis",
    parentSessionId,
    kind: "sidechain",
    sessionOrigin: "user",
    taskId: task.id,
    makeCurrent: false
  });
  internals.taskStore.updateTask(workspace.id, task.id, {
    childSessionId: visibleChild.id,
    status: "running"
  });
  internals.subagentStore.writeMetadata(workspace.id, parentSessionId, visibleChild.id, {
    agentType: "explorer",
    status: "running"
  });

  const controller = new AbortController();
  internals.runningSessions.add(visibleChild.id);
  internals.runningSessionControllers.set(visibleChild.id, controller);

  assert.throws(
    () =>
      runtime.deleteSessionForApp({
        workspaceId: workspace.id,
        sessionId: parentSessionId
      }),
    /running subagent tasks/i
  );

  // 不应中止也不应删除父子会话
  assert.equal(controller.signal.aborted, false);
  assert.notEqual(internals.sessionStore.getSession(workspace.id, parentSessionId), null);
  assert.notEqual(internals.sessionStore.getSession(workspace.id, visibleChild.id), null);
});

test("legacy orphan Memory extraction sidechain sessions without metadata stay hidden", () => {
  const dataRoot = createTempDir("paopao-del-legacy-orphan-data-");
  const projectDir = createTempDir("paopao-del-legacy-orphan-ws-");
  const runtime = createPaopaoRuntime({ dataRoot });
  const internals = getRuntimeInternals(runtime);

  const initialApp = runtime.openWorkspaceForApp(projectDir);
  const workspace = initialApp.workspace!;
  const primarySessionId = initialApp.session!.id;

  // 模拟历史上遗留在磁盘上的孤儿 Memory extraction 会话（sessionOrigin 为 user，且父会话和 metadata 均已不存在）
  internals.sessionStore.createSession(workspace, {
    title: "Memory extraction: agent:primary",
    parentSessionId: "session_already_deleted",
    kind: "sidechain",
    sessionOrigin: "user",
    makeCurrent: false
  });

  const refreshed = runtime.openWorkspaceForApp(projectDir);
  assert.deepEqual(
    refreshed.sessions.map((s) => s.id),
    [primarySessionId]
  );
});

test("deleting parent while real QueryLoop memory-extractor is running does not recreate deleted dirs on abort", async () => {
  const dataRoot = createTempDir("paopao-del-real-abort-data-");
  const projectDir = createTempDir("paopao-del-real-abort-ws-");
  const gateway = new AbortableBlockingGateway();
  const runtime = createPaopaoRuntime({ dataRoot, modelGateway: gateway });
  const internals = getRuntimeInternals(runtime) as ReturnType<typeof getRuntimeInternals> & {
    runSession: (input: {
      workspace: unknown;
      sessionId: string;
      initialUserPrompt: string;
      promptId: string;
      resumeReason: "subagent_completion";
    }) => Promise<void>;
  };

  const initialApp = runtime.openWorkspaceForApp(projectDir);
  const workspace = initialApp.workspace!;
  const parentApp = runtime.createSessionForApp({ workspaceId: workspace.id, title: "将被删除的主会话" });
  const parentSessionId = parentApp.session!.id;

  const task = internals.taskStore.createTask(workspace.id, {
    workspaceId: workspace.id,
    sessionId: parentSessionId,
    kind: "subagent",
    title: "Memory extraction: project",
    input: "extract"
  });
  const extractorChild = internals.sessionStore.createSession(workspace, {
    title: "Memory extraction: project",
    parentSessionId,
    kind: "sidechain",
    sessionOrigin: "internal",
    taskId: task.id,
    makeCurrent: false
  });
  internals.taskStore.updateTask(workspace.id, task.id, {
    childSessionId: extractorChild.id,
    status: "running"
  });
  internals.subagentStore.writeMetadata(workspace.id, parentSessionId, extractorChild.id, {
    agentType: "memory-extractor",
    status: "running"
  });

  // 启动真实 QueryLoop.run 并在模型请求阻塞时删除父会话
  const runPromise = internals.runSession({
    workspace,
    sessionId: extractorChild.id,
    initialUserPrompt: "extract durable memory",
    promptId: "prompt_test_abort",
    resumeReason: "subagent_completion"
  });
  await gateway.started;

  runtime.deleteSessionForApp({
    workspaceId: workspace.id,
    sessionId: parentSessionId
  });

  // 等待真实异步 abort 收尾完全结束
  await runPromise;

  const workspaceDir = path.join(dataRoot, "workspaces", workspace.id);
  assert.equal(fs.existsSync(path.join(workspaceDir, parentSessionId)), false, "Parent dir must not be recreated");
  assert.equal(fs.existsSync(path.join(workspaceDir, extractorChild.id)), false, "Child dir must not be recreated");
  assert.equal(internals.sessionStore.getSession(workspace.id, extractorChild.id), null);
});

test("multi-level cascade deletes grandchildren and creates a fresh visible session when deleting the last visible one", () => {
  const dataRoot = createTempDir("paopao-del-multilevel-data-");
  const projectDir = createTempDir("paopao-del-multilevel-ws-");
  const runtime = createPaopaoRuntime({ dataRoot });
  const internals = getRuntimeInternals(runtime);

  const initialApp = runtime.openWorkspaceForApp(projectDir);
  const workspace = initialApp.workspace!;
  const onlyParentId = initialApp.session!.id;

  const completedChild = internals.sessionStore.createSession(workspace, {
    title: "Explorer child",
    parentSessionId: onlyParentId,
    kind: "sidechain",
    sessionOrigin: "user",
    makeCurrent: false
  });
  internals.subagentStore.writeMetadata(workspace.id, onlyParentId, completedChild.id, {
    agentType: "explorer",
    status: "completed"
  });

  const runningGrandchild = internals.sessionStore.createSession(workspace, {
    title: "Memory extraction: agent:explorer",
    parentSessionId: completedChild.id,
    kind: "sidechain",
    sessionOrigin: "internal",
    makeCurrent: false
  });
  internals.subagentStore.writeMetadata(workspace.id, completedChild.id, runningGrandchild.id, {
    agentType: "memory-extractor",
    status: "running"
  });
  const grandchildController = new AbortController();
  internals.runningSessions.add(runningGrandchild.id);
  internals.runningSessionControllers.set(runningGrandchild.id, grandchildController);

  const afterDelete = runtime.deleteSessionForApp({
    workspaceId: workspace.id,
    sessionId: onlyParentId
  });

  assert.equal(grandchildController.signal.aborted, true);
  assert.equal(internals.sessionStore.getSession(workspace.id, onlyParentId), null);
  assert.equal(internals.sessionStore.getSession(workspace.id, completedChild.id), null);
  assert.equal(internals.sessionStore.getSession(workspace.id, runningGrandchild.id), null);
  assert.equal(afterDelete.sessions.length, 1);
  assert.notEqual(afterDelete.session?.id, onlyParentId);
  assert.equal(afterDelete.session?.kind, "primary");
});
