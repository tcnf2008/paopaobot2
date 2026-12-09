import assert from "node:assert/strict";
import test from "node:test";
import type { SessionSnapshot } from "@paopao/shared";
import {
  buildSidebarSessionTree,
  collectSidebarAncestorSessionIds
} from "./sidebarSessionTree";

function createSession(
  overrides: Partial<SessionSnapshot> & Pick<SessionSnapshot, "id" | "title">
): SessionSnapshot {
  const now = "2026-04-14T10:00:00.000Z";
  return {
    id: overrides.id,
    workspaceId: overrides.workspaceId ?? "ws-1",
    title: overrides.title,
    titleSource: overrides.titleSource ?? "manual",
    kind: overrides.kind ?? "primary",
    status: overrides.status ?? "idle",
    parentSessionId: overrides.parentSessionId ?? null,
    taskId: overrides.taskId ?? null,
    latestUserPrompt: overrides.latestUserPrompt ?? null,
    latestPromptId: overrides.latestPromptId ?? null,
    latestToolCallId: overrides.latestToolCallId ?? null,
    latestToolName: overrides.latestToolName ?? null,
    lastMessageAt: overrides.lastMessageAt ?? null,
    messageCount: overrides.messageCount ?? 0,
    compactedMessageCount: overrides.compactedMessageCount ?? 0,
    contextUsage: overrides.contextUsage ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now
  };
}

test("buildSidebarSessionTree nests child sessions under their parent", () => {
  const sessions = [
    createSession({ id: "parent", title: "Parent" }),
    createSession({ id: "child-1", title: "Child 1", kind: "sidechain", parentSessionId: "parent" }),
    createSession({ id: "orphan", title: "Orphan", parentSessionId: "missing" }),
    createSession({ id: "child-2", title: "Child 2", kind: "sidechain", parentSessionId: "parent" })
  ];

  const tree = buildSidebarSessionTree(sessions);

  assert.deepEqual(
    tree.map((node) => ({
      id: node.session.id,
      children: node.children.map((child) => child.session.id)
    })),
    [
      { id: "parent", children: ["child-1", "child-2"] },
      { id: "orphan", children: [] }
    ]
  );
});

test("buildSidebarSessionTree keeps primary sessions flat even if they carry a parentSessionId", () => {
  const sessions = [
    createSession({ id: "parent", title: "Parent" }),
    createSession({ id: "manual-followup", title: "Manual Follow-up", parentSessionId: "parent" })
  ];

  const tree = buildSidebarSessionTree(sessions);

  assert.deepEqual(
    tree.map((node) => ({
      id: node.session.id,
      children: node.children.map((child) => child.session.id)
    })),
    [
      { id: "parent", children: [] },
      { id: "manual-followup", children: [] }
    ]
  );
});

test("buildSidebarSessionTree omits orphan sidechain sessions whose parent is missing", () => {
  const sessions = [
    createSession({ id: "parent", title: "Parent" }),
    createSession({ id: "child-1", title: "Child 1", kind: "sidechain", parentSessionId: "parent" }),
    createSession({
      id: "orphan-sidechain",
      title: "Memory extraction: agent:primary",
      kind: "sidechain",
      parentSessionId: "deleted-parent"
    })
  ];

  const tree = buildSidebarSessionTree(sessions);

  assert.deepEqual(
    tree.map((node) => ({
      id: node.session.id,
      children: node.children.map((child) => child.session.id)
    })),
    [{ id: "parent", children: ["child-1"] }]
  );
});

test("collectSidebarAncestorSessionIds returns the full parent chain", () => {
  const sessions = [
    createSession({ id: "root", title: "Root" }),
    createSession({ id: "parent", title: "Parent", kind: "sidechain", parentSessionId: "root" }),
    createSession({ id: "child", title: "Child", kind: "sidechain", parentSessionId: "parent" })
  ];

  assert.deepEqual(collectSidebarAncestorSessionIds(sessions, "child"), ["parent", "root"]);
  assert.deepEqual(collectSidebarAncestorSessionIds(sessions, "root"), []);
  assert.deepEqual(collectSidebarAncestorSessionIds(sessions, "missing"), []);
});
