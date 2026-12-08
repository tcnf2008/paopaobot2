import assert from "node:assert/strict";
import test from "node:test";
import { LifecycleHookRegistry } from "./LifecycleHookRegistry.ts";
import type { PreToolUseHookContext } from "./types.ts";

function makeContext(input: Record<string, unknown>): PreToolUseHookContext {
  return {
    toolName: "Bash",
    input,
    workspace: {
      id: "ws_1",
      name: "test",
      rootPath: "/tmp/test",
      folders: [],
      defaultFolderId: "f_1",
      createdAt: "2026-01-01T00:00:00Z",
      lastOpenedAt: "2026-01-01T00:00:00Z"
    },
    session: {
      id: "sess_1",
      workspaceId: "ws_1",
      title: "test",
      kind: "primary",
      status: "idle",
      createdAt: "2026-01-01T00:00:00Z",
      lastMessageAt: null,
      messageCount: 0,
      compactedMessageCount: 0
    } as unknown as PreToolUseHookContext["session"],
    accessPermission: "workspace_only",
    executionContext: {
      workspaceRoot: "/tmp/test",
      accessPermission: "workspace_only"
    } as PreToolUseHookContext["executionContext"]
  };
}

test("LifecycleHookRegistry chains input mutations and short-circuits on deny/require_approval", async () => {
  const registry = new LifecycleHookRegistry();
  const order: string[] = [];

  registry.registerPreToolUse((ctx) => {
    order.push("first");
    return {
      decision: "allow",
      updatedInput: { ...ctx.input, normalized: true }
    };
  });
  registry.registerPreToolUse((ctx) => {
    order.push("second");
    assert.equal(ctx.input.normalized, true);
    return { decision: "deny", reason: "blocked by test" };
  });
  registry.registerPreToolUse(() => {
    order.push("third");
    return { decision: "allow" };
  });

  const decision = await registry.runPreToolUse(makeContext({ command: "echo hi" }));
  assert.equal(decision.decision, "deny");
  assert.deepEqual(order, ["first", "second"]);
});
