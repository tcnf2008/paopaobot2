import { test } from "node:test";
import assert from "node:assert/strict";
import { bashProcessManager } from "./bashProcessManager.ts";

test("bashProcessManager starts a background process, polls output, and kills it", async () => {
  const isWindows = process.platform === "win32";
  const shellPath = isWindows ? "cmd.exe" : "/bin/sh";
  // 运行一个持续输出几秒的长效命令
  const shellArgs = isWindows
    ? ["/c", "echo start-bg && ping -n 3 127.0.0.1 > nul && echo end-bg"]
    : ["-c", "echo start-bg; sleep 2; echo end-bg"];

  const { record, initialOutput } = await bashProcessManager.startProcess({
    command: "test-bg-command",
    cwd: process.cwd(),
    env: process.env,
    shellPath,
    shellArgs,
    sessionId: "test-session-123",
    initialWaitMs: 300
  });

  assert.ok(record.id.startsWith("bg_proc_"));
  assert.equal(record.command, "test-bg-command");
  assert.equal(record.status, "running");
  assert.ok(initialOutput.includes("start-bg"));

  // 轮询输出
  const polled = bashProcessManager.getProcess(record.id);
  assert.ok(polled);
  assert.equal(polled.record.id, record.id);
  assert.ok(polled.recentOutput.includes("start-bg"));

  // 列出指定会话的进程
  const list = bashProcessManager.listProcesses("test-session-123");
  assert.ok(list.some((item) => item.id === record.id));

  // 终止进程
  const killed = await bashProcessManager.killProcess(record.id);
  assert.equal(killed, true);

  const afterKill = bashProcessManager.getProcess(record.id);
  assert.equal(afterKill?.record.status, "killed");
});

test("bashProcessManager clean up all processes for a session", async () => {
  const isWindows = process.platform === "win32";
  const shellPath = isWindows ? "cmd.exe" : "/bin/sh";
  const shellArgs = isWindows ? ["/c", "ping -n 5 127.0.0.1 > nul"] : ["-c", "sleep 5"];

  const { record } = await bashProcessManager.startProcess({
    command: "sleep-command",
    cwd: process.cwd(),
    env: process.env,
    shellPath,
    shellArgs,
    sessionId: "session-cleanup-test",
    initialWaitMs: 100
  });

  assert.equal(record.status, "running");
  await bashProcessManager.killAllForSession("session-cleanup-test");

  const status = bashProcessManager.getProcess(record.id);
  assert.equal(status?.record.status, "killed");
});
