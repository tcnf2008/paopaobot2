import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSafePublicHttpUrl,
  evaluateToolPermissionPolicy,
  isSensitiveFilePath
} from "./PermissionPolicyEngine.ts";

test("isSensitiveFilePath detects secrets while allowing template examples", () => {
  assert.equal(isSensitiveFilePath("/repo/.env"), true);
  assert.equal(isSensitiveFilePath("/repo/.env.production"), true);
  assert.equal(isSensitiveFilePath("/repo/.env.example"), false);
  assert.equal(isSensitiveFilePath("/Users/test/.ssh/id_rsa"), true);
  assert.equal(isSensitiveFilePath("/repo/certs/server.pem"), true);
  assert.equal(isSensitiveFilePath("/repo/src/index.ts"), false);
});

test("evaluateToolPermissionPolicy blocks extreme commands and requires approval for high-risk commands", () => {
  const denied = evaluateToolPermissionPolicy({
    toolName: "Bash",
    toolInput: { command: "rm -rf /" }
  });
  assert.equal(denied.decision, "deny");

  const forcedPush = evaluateToolPermissionPolicy({
    toolName: "Bash",
    toolInput: { command: "git push --force origin main" }
  });
  assert.equal(forcedPush.decision, "require_approval");

  const safeCmd = evaluateToolPermissionPolicy({
    toolName: "Bash",
    toolInput: { command: "git status" }
  });
  assert.equal(safeCmd.decision, "allow");
});

test("assertSafePublicHttpUrl blocks SSRF private/metadata targets and non-http protocols", () => {
  assert.throws(() => assertSafePublicHttpUrl("file:///etc/passwd"));
  assert.throws(() => assertSafePublicHttpUrl("http://169.254.169.254/latest/meta-data/"));
  assert.throws(() => assertSafePublicHttpUrl("http://127.0.0.1:8080/admin"));
  assert.throws(() => assertSafePublicHttpUrl("http://10.0.0.1/internal"));

  const allowedLocalBrowser = assertSafePublicHttpUrl("http://127.0.0.1:3000", {
    allowLoopback: true
  });
  assert.equal(allowedLocalBrowser.hostname, "127.0.0.1");

  const publicUrl = assertSafePublicHttpUrl("https://example.com/docs");
  assert.equal(publicUrl.hostname, "example.com");
});
