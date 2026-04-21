import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  assertCommandWithinAccessPolicy,
  ensurePathInsideWorkspace
} from "./common.ts";

const workspaceRoot = path.resolve("/tmp/paopao-workspace");

test("ensurePathInsideWorkspace rejects outside paths in workspace_only mode", () => {
  assert.throws(
    () => ensurePathInsideWorkspace(workspaceRoot, "/tmp/elsewhere/file.txt", "workspace_only"),
    /outside the workspace/
  );
});

test("ensurePathInsideWorkspace allows outside paths in full_disk_access mode", () => {
  assert.equal(
    ensurePathInsideWorkspace(workspaceRoot, "/tmp/elsewhere/file.txt", "full_disk_access"),
    path.resolve("/tmp/elsewhere/file.txt")
  );
});

test("ensurePathInsideWorkspace allows configured session directories in workspace_only mode", () => {
  const sessionScratchDir = path.resolve("/tmp/paopao/workspaces/ws_test/sessions/session_1/scratchpad");
  const targetPath = path.join(sessionScratchDir, "artifact.txt");

  assert.equal(
    ensurePathInsideWorkspace(workspaceRoot, targetPath, "workspace_only", {
      allowedRoots: [sessionScratchDir]
    }),
    targetPath
  );
});

test("assertCommandWithinAccessPolicy rejects shell commands that escape the workspace", () => {
  assert.throws(
    () => assertCommandWithinAccessPolicy("cat /tmp/elsewhere/file.txt", workspaceRoot, "workspace_only"),
    /outside the workspace/
  );
});

test("assertCommandWithinAccessPolicy allows shell commands within full disk access", () => {
  assert.doesNotThrow(() =>
    assertCommandWithinAccessPolicy("cat /tmp/elsewhere/file.txt", workspaceRoot, "full_disk_access")
  );
});

test("assertCommandWithinAccessPolicy resolves parent traversals from the command cwd", () => {
  const sessionScratchDir = path.resolve("/tmp/paopao/workspaces/ws_test/sessions/session_1/scratchpad");
  const commandCwd = path.join(sessionScratchDir, "nested");

  assert.doesNotThrow(() =>
    assertCommandWithinAccessPolicy("cat ../artifact.txt", workspaceRoot, "workspace_only", {
      allowedRoots: [sessionScratchDir],
      resolveRelativeTo: commandCwd
    })
  );
});
