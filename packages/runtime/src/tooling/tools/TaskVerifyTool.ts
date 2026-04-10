import { exec, execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { TaskVerificationCheckSnapshot } from "@paopao/shared";
import { buildTool } from "../buildTool.ts";
import {
  assertCommandWithinAccessPolicy,
  coerceOptionalInteger,
  coerceOptionalString,
  coerceRequiredString,
  truncatePreview
} from "../common.ts";
import { updateTaskPlanForPhase } from "../../planning/taskPlan.ts";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

type TaskVerifyInput = {
  task_id: string;
  command: string;
  label?: string;
  success_criteria?: string;
  timeout?: number;
};

let cachedWindowsShell: string | null | undefined;

function findWindowsCommand(command: string): string | null {
  const result = spawnSync("where.exe", [command], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8"
  });
  if (result.status !== 0) {
    return null;
  }

  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? null;
}

function resolveWindowsShell(): string {
  if (cachedWindowsShell !== undefined) {
    if (!cachedWindowsShell) {
      throw new Error("PowerShell was not found on this Windows machine.");
    }
    return cachedWindowsShell;
  }

  const candidates = [
    findWindowsCommand("pwsh.exe"),
    findWindowsCommand("pwsh"),
    (() => {
      const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
      const commonPwsh = `${programFiles}\\PowerShell\\7\\pwsh.exe`;
      return existsSync(commonPwsh) ? commonPwsh : null;
    })(),
    (() => {
      const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
      const windowsPowerShell = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      return existsSync(windowsPowerShell) ? windowsPowerShell : null;
    })(),
    findWindowsCommand("powershell.exe"),
    findWindowsCommand("powershell")
  ].filter((candidate): candidate is string => Boolean(candidate));

  cachedWindowsShell = candidates[0] ?? null;
  if (!cachedWindowsShell) {
    throw new Error("PowerShell was not found on this Windows machine.");
  }
  return cachedWindowsShell;
}

function resolveShell(): string {
  if (process.platform === "win32") {
    return resolveWindowsShell();
  }
  if (existsSync("/bin/zsh")) {
    return "/bin/zsh";
  }
  if (existsSync("/bin/bash")) {
    return "/bin/bash";
  }
  return process.env.SHELL || "/bin/sh";
}

function buildWindowsPowerShellArgs(shellPath: string, command: string): string[] {
  const utf8Prelude = [
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "try { chcp 65001 > $null } catch {}"
  ].join("; ");
  const commandText = `${utf8Prelude}; ${command}`;
  const shellName = shellPath.toLowerCase();
  const baseArgs = ["-NoLogo", "-NoProfile", "-NonInteractive"];
  if (shellName.endsWith("powershell.exe")) {
    baseArgs.push("-ExecutionPolicy", "Bypass");
  }
  baseArgs.push("-Command", commandText);
  return baseArgs;
}

function buildSummary(command: string, stdout: string, stderr: string, exitCode: number): string {
  const output = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
  return [
    `Verification command: ${command}`,
    `Exit code: ${exitCode}`,
    output ? `Output:\n${output}` : "Output: (no output)"
  ].join("\n");
}

export const TaskVerifyTool = buildTool({
  name: "TaskVerify",
  description: `对当前或指定 task 运行一次显式验证命令，并把结果写回 task verification 状态。

用法：
- 当任务需要测试、lint、构建、脚本校验或其他命令行验收时，使用 TaskVerify。
- 优先使用精确、可复现的验证命令，不要用含糊的“看起来没问题”代替证据。
- TaskVerify 负责记录验收证据，不自动等同于 task 已完成；必要时再用 TaskUpdate 明确更新状态。
- command 必须是可直接在 workspace root 运行的精确命令。
- task_id 用于指定要更新的 task。
- label 是这次验证的简短标题，例如 unit tests、lint 或 build。
- success_criteria 用于记录这次验证判断通过的标准。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      task_id: {
        type: "string",
        description: "要写回验证结果的 task id。"
      },
      command: {
        type: "string",
        description: "用于验证任务完成情况的 shell 命令。"
      },
      label: {
        type: "string",
        description: "本次验证的短标签。"
      },
      success_criteria: {
        type: "string",
        description: "本次验证通过的判定标准。"
      },
      timeout: {
        type: "integer",
        minimum: 1,
        description: "验证命令超时时间，单位毫秒。"
      }
    },
    required: ["task_id", "command"]
  },
  maxResultSizeChars: 20_000,
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): TaskVerifyInput {
    return {
      task_id: coerceRequiredString(input.task_id, "task_id"),
      command: coerceRequiredString(input.command, "command"),
      label: coerceOptionalString(input.label, "label"),
      success_criteria: coerceOptionalString(input.success_criteria, "success_criteria"),
      timeout: coerceOptionalInteger(input.timeout, "timeout")
    };
  },
  getInputSummary(input) {
    return `${input.task_id}: ${input.label ?? input.command}`;
  },
  getStepTitle(input) {
    return `Verify task ${input.task_id}`;
  },
  async execute(input, context) {
    if (!context.taskStore) {
      throw new Error("Task verification is not available in this runtime.");
    }

    const task = context.taskStore.getTask(context.workspaceRoot, input.task_id);
    if (!task) {
      throw new Error(`Task not found: ${input.task_id}`);
    }

    assertCommandWithinAccessPolicy(
      input.command,
      context.workspaceRoot,
      context.accessPermission
    );

    const timeout = input.timeout ?? 60_000;
    let stdout = "";
    let stderr = "";
    let exitCode = 0;

    try {
      if (process.platform === "win32") {
        const shellPath = resolveWindowsShell();
        const result = await execFileAsync(
          shellPath,
          buildWindowsPowerShellArgs(shellPath, input.command),
          {
            cwd: context.workspaceRoot,
            timeout,
            maxBuffer: 8 * 1024 * 1024,
            encoding: "utf8",
            windowsHide: true
          }
        );
        stdout = result.stdout;
        stderr = result.stderr;
      } else {
        const result = await execAsync(input.command, {
          cwd: context.workspaceRoot,
          timeout,
          maxBuffer: 8 * 1024 * 1024,
          shell: resolveShell()
        });
        stdout = result.stdout;
        stderr = result.stderr;
      }
    } catch (error) {
      const execError = error as {
        stdout?: string;
        stderr?: string;
        code?: number;
      };
      stdout = execError.stdout ?? "";
      stderr = execError.stderr ?? "";
      exitCode = typeof execError.code === "number" ? execError.code : 1;
    }

    const succeeded = exitCode === 0;
    const now = new Date().toISOString();
    const label = input.label?.trim() || input.command;
    const summary = buildSummary(input.command, stdout, stderr, exitCode);
    const verificationStatus = succeeded ? "passed" as const : "failed" as const;
    const nextCheck: TaskVerificationCheckSnapshot = {
      id: `verify_${task.verification.attempts + 1}`,
      label,
      command: input.command,
      status: verificationStatus,
      exitCode,
      summary: input.success_criteria
        ? `${input.success_criteria}\n\n${summary}`
        : summary,
      lastRunAt: now
    };
    const checks: TaskVerificationCheckSnapshot[] = [
      ...task.verification.checks,
      nextCheck
    ].slice(-10);
    const verification = {
      status: verificationStatus,
      strategy: "command" as const,
      attempts: task.verification.attempts + 1,
      lastRunAt: now,
      summary: input.success_criteria
        ? `${input.success_criteria}\n\n${summary}`
        : summary,
      checks
    };
    const phase = succeeded ? "verifying" as const : "blocked" as const;
    const nextTask = context.taskStore.updateTask(context.workspaceRoot, task.id, {
      phase,
      status: succeeded ? "running" : "failed",
      verification,
      latestSummary: verification.summary,
      errorText: succeeded ? null : verification.summary,
      plan: updateTaskPlanForPhase({
        plan: task.plan,
        phase,
        nowIso: now,
        note: verification.summary
      })
    });

    const rawOutputText = [
      `Verified task ${task.id}.`,
      `status: ${verification.status}`,
      `label: ${label}`,
      `attempts: ${verification.attempts}`,
      "",
      verification.summary ?? summary
    ].join("\n");
    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText),
      mimeType: "text/plain",
      artifactKind: "report" as const,
      llmContent: {
        task: nextTask,
        verification
      },
      contextModifier: {
        latestSummary: verification.summary
      }
    };
  }
});
