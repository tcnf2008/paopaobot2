import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import { promisify } from "node:util";
import { buildTool } from "../buildTool.ts";
import { getSyncedEnvironment } from "../shellEnvironment.ts";
import { interpretCommandResult } from "./bashCommandSemantics.ts";
import { bashProcessManager } from "../bashProcessManager.ts";
import {
  assertCommandWithinAccessPolicy,
  coerceOptionalBoolean,
  coerceOptionalInteger,
  coerceOptionalString,
  tokenizeArgs,
  truncatePreview
} from "../common.ts";

const execFileAsync = promisify(execFile);

function runShellCommandWithProcessGroup(
  command: string,
  options: {
    cwd: string;
    timeout: number;
    maxBuffer: number;
    shell: string;
    env: Record<string, string | undefined>;
    signal?: AbortSignal;
  }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const useDetachedGroup = process.platform !== "win32";
    const child = spawn(options.shell, process.platform === "win32" ? ["-Command", command] : ["-c", command], {
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv,
      detached: useDetachedGroup,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const killProcessTree = () => {
      if (child.pid === undefined) {
        return;
      }
      if (useDetachedGroup) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // fallback
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree();
    }, options.timeout);

    const onAbort = () => {
      killProcessTree();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(options.signal?.reason ?? new Error("Command aborted."));
      }
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < options.maxBuffer) {
        stdout += chunk.toString();
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < options.maxBuffer) {
        stderr += chunk.toString();
      }
    });

    child.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);

      if (timedOut) {
        reject(Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGTERM", code: "ETIMEDOUT", stdout, stderr }));
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(Object.assign(new Error(`Command exited with code ${code ?? "null"}`), { code, signal, stdout, stderr }));
    });
  });
}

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

  const firstMatch = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);

  return firstMatch ?? null;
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

type BashToolInput = {
  command?: string;
  action?: "execute" | "get_output" | "kill" | "list";
  process_id?: string;
  timeout?: number;
  description?: string;
  cwd_mode?: "workspace_root" | "session_output" | "session_scratch" | "session_data";
  run_in_background?: boolean;
  dangerouslyDisableSandbox?: boolean;
};

const BASH_TOOL_DESCRIPTION = `在当前 workspace 内执行 shell 命令与管理后台常驻进程。

用法：
- 默认 action='execute' 执行精确 shell 命令。
- 当需要启动常驻后台服务（如开发服务器、长期构建、watch 测试等）时，把 run_in_background 设为 true，会立即返回 process_id。
- 后续可通过 action='get_output' 与 process_id 查询后台进程的最新输出。
- 需要停止后台服务时，传入 action='kill' 与 process_id。
- 需要查看当前所有后台服务时，传入 action='list'。
- command 应该是你要执行的精确 shell 命令（action='execute' 时必填）。
- 默认会以 workspace root 作为当前工作目录执行。
- 当命令主要用于生成临时脚本或中间产物时，优先把 cwd_mode 设为 session_scratch。
- 当命令主要用于落最终交付文件时，优先把 cwd_mode 设为 session_output。
- 需要访问 runtime sidecar 数据时，才使用 cwd_mode=session_data。
- Bash 环境中会注入 \`PAOPAO_WORKSPACE_ROOT\`、\`PAOPAO_SESSION_OUTPUT_DIR\`、\`PAOPAO_SESSION_SCRATCH_DIR\`、\`PAOPAO_SESSION_DATA_DIR\`、\`PAOPAO_SESSION_DIR\`。
- 在 win32 上，这个工具实际通过 PowerShell 执行，只能使用 PowerShell 兼容命令。
- 如果有帮助，可以用 description 记录一条简短、便于人理解的目的说明。
- 除非用户明确要求破坏性操作，否则优先使用非破坏性命令。`;

function parseBashCommand(argsText: string): BashToolInput | null {
  const trimmed = argsText.trim();
  if (!trimmed) {
    return null;
  }

  const tokens = tokenizeArgs(trimmed);
  let timeout: number | undefined;
  let description: string | undefined;
  let cwdMode: BashToolInput["cwd_mode"];
  let runInBackground = false;
  let disableSandbox = false;
  let commandStartIndex = 0;

  while (commandStartIndex < tokens.length) {
    const token = tokens[commandStartIndex];
    if (token === "--timeout") {
      const nextValue = Number.parseInt(tokens[commandStartIndex + 1] ?? "", 10);
      if (!Number.isFinite(nextValue)) {
        throw new Error("--timeout expects an integer.");
      }
      timeout = nextValue;
      commandStartIndex += 2;
      continue;
    }
    if (token === "--description") {
      description = tokens[commandStartIndex + 1];
      commandStartIndex += 2;
      continue;
    }
    if (token === "--cwd-mode") {
      cwdMode = normalizeCwdMode(tokens[commandStartIndex + 1]);
      commandStartIndex += 2;
      continue;
    }
    if (token === "--run-in-background") {
      runInBackground = true;
      commandStartIndex += 1;
      continue;
    }
    if (token === "--dangerously-disable-sandbox") {
      disableSandbox = true;
      commandStartIndex += 1;
      continue;
    }
    break;
  }

  const command = tokens.slice(commandStartIndex).join(" ").trim();
  if (!command) {
    return null;
  }

  return {
    command,
    timeout,
    description,
    cwd_mode: cwdMode,
    run_in_background: runInBackground || undefined,
    dangerouslyDisableSandbox: disableSandbox || undefined
  };
}

function normalizeCwdMode(
  value: unknown
): BashToolInput["cwd_mode"] | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (
    value === "workspace_root" ||
    value === "session_output" ||
    value === "session_scratch" ||
    value === "session_data"
  ) {
    return value;
  }

  throw new Error(
    "cwd_mode must be one of: workspace_root, session_output, session_scratch, session_data."
  );
}

function assertSafeBashCommand(command: string): void {
  const blockedPatterns = [
    /\brm\s+-rf\s+\//,
    /\bshutdown\b/,
    /\breboot\b/,
    /\bmkfs\b/,
    /\bdd\s+if=/
  ];

  const matched = blockedPatterns.find((pattern) => pattern.test(command));
  if (matched) {
    throw new Error(`Blocked dangerous Bash command: ${command}`);
  }
}

function buildWindowsPowerShellArgs(shellPath: string, command: string): string[] {
  const utf8Prelude = [
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "try { chcp 65001 > $null } catch {}"
  ].join("; ");
  const exitCodeCapture = "; $_ec = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($?) { 0 } else { 1 }; exit $_ec";
  const commandText = `${utf8Prelude}; ${command}${exitCodeCapture}`;
  const shellName = shellPath.toLowerCase();
  const baseArgs = ["-NoLogo", "-NoProfile", "-NonInteractive"];

  if (shellName.endsWith("powershell.exe")) {
    baseArgs.push("-ExecutionPolicy", "Bypass");
  }

  baseArgs.push("-Command", commandText);
  return baseArgs;
}

export const BashTool = buildTool({
  name: "Bash",
  description: BASH_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: ["execute", "get_output", "kill", "list"],
        description:
          "操作类型：execute 执行 shell 命令（默认）；get_output 获取后台进程的输出；kill 终止后台进程；list 列出当前活跃的后台进程。"
      },
      process_id: {
        type: "string",
        description: "后台进程 ID（action 为 get_output 或 kill 时必填）。"
      },
      command: {
        type: "string",
        description:
          "要执行的精确 shell 命令（action 为 execute 时必填）。默认在 workspace root 中运行；可通过 cwd_mode 切换到 output/scratch/data 目录。"
      },
      timeout: {
        type: "integer",
        minimum: 1,
        description:
          "可选的超时时间，单位毫秒。默认值为 60000 (60秒)。后台任务不受此超时限制。"
      },
      description: {
        type: "string",
        description:
          "用主动语态简短说明该命令要做什么。简单命令保持简洁；当命令本身不易一眼看懂时再填写。"
      },
      cwd_mode: {
        type: "string",
        enum: ["workspace_root", "session_output", "session_scratch", "session_data"],
        description:
          "可选的工作目录模式。默认是 workspace_root；生成临时文件时优先用 session_scratch，落最终交付文件时优先用 session_output。"
      },
      run_in_background: {
        type: "boolean",
        description:
          "设为 true 时在后台启动该命令（例如长效服务、watch 任务），立即返回 process_id。可通过 action='get_output' 查询最新日志，或 action='kill' 终止该进程。"
      },
      dangerouslyDisableSandbox: {
        type: "boolean",
        description:
          "为未来 sandbox 控制预留的兼容字段。除非 runtime 策略明确要求，否则保持未设置。"
      }
    }
  },
  maxResultSizeChars: 20_000,
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  parseCommand(argsText): BashToolInput | null {
    return parseBashCommand(argsText);
  },
  normalizeInput(input): BashToolInput {
    const rawAction = coerceOptionalString(input.action, "action");
    const action = (rawAction as BashToolInput["action"]) ?? "execute";
    const command = coerceOptionalString(input.command, "command");

    if (action === "execute" && !command) {
      throw new Error("command is required when action is 'execute'.");
    }

    return {
      action,
      process_id: coerceOptionalString(input.process_id, "process_id"),
      command,
      timeout: coerceOptionalInteger(input.timeout, "timeout"),
      description: coerceOptionalString(input.description, "description"),
      cwd_mode: normalizeCwdMode(coerceOptionalString(input.cwd_mode, "cwd_mode")),
      run_in_background: coerceOptionalBoolean(input.run_in_background, "run_in_background"),
      dangerouslyDisableSandbox: coerceOptionalBoolean(
        input.dangerouslyDisableSandbox,
        "dangerouslyDisableSandbox"
      )
    };
  },
  getInputSummary(input): string {
    if (input.action === "list") {
      return "List background processes";
    }
    if (input.action === "get_output") {
      return `Poll output for process: ${input.process_id}`;
    }
    if (input.action === "kill") {
      return `Kill process: ${input.process_id}`;
    }
    const summary = input.description ? `${input.description}: ${input.command}` : input.command ?? "";
    const bg = input.run_in_background ? " [background]" : "";
    return input.cwd_mode ? `${summary}${bg} [cwd_mode=${input.cwd_mode}]` : `${summary}${bg}`;
  },
  getStepTitle(input): string {
    if (input.action === "list") {
      return "List background processes";
    }
    if (input.action === "get_output") {
      return `Get background output: ${input.process_id}`;
    }
    if (input.action === "kill") {
      return `Kill background process: ${input.process_id}`;
    }
    return input.run_in_background
      ? `Start background shell command: ${input.command}`
      : `Run shell command: ${input.command}`;
  },
  async execute(input, context): Promise<{
    rawOutputText: string;
    preview: string;
    mimeType: string;
    artifactKind: "log";
    llmContent: Record<string, unknown>;
    buildPersistedLlmContent: (persisted: {
      artifactId: string;
      storageUri: string;
      sizeBytes: number;
      preview: string;
      previewSizeBytes: number;
    }) => Record<string, unknown>;
  }> {
    const action = input.action ?? "execute";

    if (action === "list") {
      const processes = bashProcessManager.listProcesses(context.sessionId);
      const rawOutputText = processes.length === 0
        ? "当前没有正在运行的后台进程。"
        : processes
            .map(
              (p) =>
                `ID: ${p.id} | PID: ${p.pid ?? "unknown"} | Status: ${p.status} | Runtime: ${Math.round(p.runtimeDurationMs / 1000)}s | Command: ${p.command}`
            )
            .join("\n");

      return {
        rawOutputText,
        preview: truncatePreview(rawOutputText),
        mimeType: "text/plain",
        artifactKind: "log",
        llmContent: {
          action: "list",
          processes
        },
        buildPersistedLlmContent: () => ({
          action: "list",
          processes
        })
      };
    }

    if (action === "get_output") {
      if (!input.process_id) {
        throw new Error("process_id is required for action 'get_output'.");
      }
      const proc = bashProcessManager.getProcess(input.process_id);
      if (!proc) {
        throw new Error(`Background process ${input.process_id} not found.`);
      }

      const rawOutputText = [
        `Process ID: ${proc.record.id} (PID: ${proc.record.pid ?? "unknown"})`,
        `Command: ${proc.record.command}`,
        `Status: ${proc.record.status} (Runtime: ${Math.round(proc.runtimeDurationMs / 1000)}s)`,
        `--- Recent Output (${proc.record.outputBuffer.length} lines) ---`,
        proc.recentOutput || "(no output yet)"
      ].join("\n");

      return {
        rawOutputText,
        preview: truncatePreview(rawOutputText),
        mimeType: "text/plain",
        artifactKind: "log",
        llmContent: {
          action: "get_output",
          process_id: proc.record.id,
          pid: proc.record.pid,
          status: proc.record.status,
          runtime_duration_ms: proc.runtimeDurationMs,
          output: proc.recentOutput
        },
        buildPersistedLlmContent: (persisted) => ({
          action: "get_output",
          process_id: proc.record.id,
          status: proc.record.status,
          runtime_duration_ms: proc.runtimeDurationMs,
          output_artifact_uri: persisted.storageUri,
          output_preview: truncatePreview(proc.recentOutput, 1_500)
        })
      };
    }

    if (action === "kill") {
      if (!input.process_id) {
        throw new Error("process_id is required for action 'kill'.");
      }
      const success = await bashProcessManager.killProcess(input.process_id);
      const rawOutputText = success
        ? `Background process ${input.process_id} has been terminated.`
        : `Background process ${input.process_id} not found or already stopped.`;

      return {
        rawOutputText,
        preview: truncatePreview(rawOutputText),
        mimeType: "text/plain",
        artifactKind: "log",
        llmContent: {
          action: "kill",
          process_id: input.process_id,
          success
        },
        buildPersistedLlmContent: () => ({
          action: "kill",
          process_id: input.process_id,
          success
        })
      };
    }

    const defaultRoot = context.defaultCwd || context.workspaceRoot;
    const workingDirectory =
      input.cwd_mode === "session_output"
        ? context.sessionOutputDir
        : input.cwd_mode === "session_scratch"
          ? context.sessionScratchDir
          : input.cwd_mode === "session_data"
            ? context.sessionDataDir
            : defaultRoot;
    if (!workingDirectory) {
      throw new Error(`cwd_mode ${input.cwd_mode ?? "workspace_root"} is not available in this session.`);
    }

    assertCommandWithinAccessPolicy(
      input.command!,
      context.workspaceRoot,
      context.accessPermission,
      {
        allowedRoots: context.allowedRoots,
        resolveRelativeTo: workingDirectory
      }
    );
    assertSafeBashCommand(input.command!);

    const baseEnvironment = getSyncedEnvironment();
    const environment = {
      ...baseEnvironment,
      CI: "true",
      GIT_TERMINAL_PROMPT: "0",
      PAGER: "cat",
      DEBIAN_FRONTEND: "noninteractive",
      PAOPAO_WORKSPACE_ROOT: context.workspaceRoot,
      ...(context.sessionId ? { PAOPAO_SESSION_ID: context.sessionId } : {}),
      ...(context.sessionOutputDir
        ? { PAOPAO_SESSION_OUTPUT_DIR: context.sessionOutputDir }
        : {}),
      ...(context.sessionScratchDir
        ? { PAOPAO_SESSION_SCRATCH_DIR: context.sessionScratchDir }
        : {}),
      ...(context.sessionDataDir
        ? {
            PAOPAO_SESSION_DATA_DIR: context.sessionDataDir,
            PAOPAO_SESSION_DIR: context.sessionDataDir
          }
        : {})
    };

    if (input.run_in_background) {
      let shellPath = resolveShell();
      let shellArgs = ["-c", input.command!];
      if (process.platform === "win32") {
        shellPath = resolveWindowsShell();
        shellArgs = buildWindowsPowerShellArgs(shellPath, input.command!);
      }

      const { record, initialOutput } = await bashProcessManager.startProcess({
        command: input.command!,
        cwd: workingDirectory,
        env: environment,
        shellPath,
        shellArgs,
        sessionId: context.sessionId
      });

      const rawOutputText = [
        `Command started in background with process ID: ${record.id} (PID: ${record.pid ?? "unknown"}).`,
        `Status: ${record.status}`,
        initialOutput
          ? `Initial output:\n${initialOutput}`
          : `(No immediate output yet. Use action='get_output' with process_id='${record.id}' to inspect output later.)`
      ].join("\n");

      return {
        rawOutputText,
        preview: truncatePreview(rawOutputText),
        mimeType: "text/plain",
        artifactKind: "log",
        llmContent: {
          command: input.command,
          background_task_id: record.id,
          pid: record.pid,
          status: record.status,
          initial_output: initialOutput,
          cwd: workingDirectory,
          cwd_mode: input.cwd_mode ?? "workspace_root",
          dangerously_disable_sandbox: input.dangerouslyDisableSandbox ?? false,
          no_output_expected: false
        },
        buildPersistedLlmContent: () => ({
          command: input.command,
          background_task_id: record.id,
          pid: record.pid,
          status: record.status,
          initial_output: initialOutput,
          cwd: workingDirectory
        })
      };
    }

    const commandToRun = input.command!;
    const timeoutMs = input.timeout ?? 60_000;
    let stdout = "";
    let stderr = "";
    let exitCode = 0;

    try {
      if (process.platform === "win32") {
        const shellPath = resolveWindowsShell();
        const result = await execFileAsync(
          shellPath,
          buildWindowsPowerShellArgs(shellPath, commandToRun),
          {
            cwd: workingDirectory,
            timeout: timeoutMs,
            maxBuffer: 8 * 1024 * 1024,
            encoding: "utf8",
            windowsHide: true,
            env: environment,
            signal: context.signal
          }
        );
        stdout = result.stdout;
        stderr = result.stderr;
        exitCode = 0;
      } else {
        const result = await runShellCommandWithProcessGroup(commandToRun, {
          cwd: workingDirectory,
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          shell: resolveShell(),
          env: environment,
          signal: context.signal
        });
        stdout = result.stdout;
        stderr = result.stderr;
        exitCode = 0;
      }
    } catch (error: unknown) {
      if (context.signal?.aborted) {
        throw error;
      }

      const execError = error as {
        killed?: boolean;
        signal?: string;
        code?: number | string;
        stdout?: string;
        stderr?: string;
      };

      if (execError?.killed && (execError?.signal === "SIGTERM" || execError?.code === "ETIMEDOUT")) {
        throw new Error(
          `Command timed out after ${timeoutMs}ms (${Math.round(timeoutMs / 1000)}s): ${input.command}. If this command needs more time, specify a larger 'timeout' parameter.`
        );
      }

      stdout = typeof execError?.stdout === "string" ? execError.stdout : "";
      stderr = typeof execError?.stderr === "string" ? execError.stderr : "";

      if (typeof execError?.code === "number") {
        exitCode = execError.code;
      } else if (execError?.signal) {
        const sigCode = os.constants.signals[execError.signal as keyof typeof os.constants.signals] ?? 9;
        exitCode = 128 + sigCode;
        if (!stderr) {
          stderr = `Process terminated by signal ${execError.signal}`;
        }
      } else {
        throw error;
      }
    }

    const semantic = interpretCommandResult(commandToRun, exitCode, stdout, stderr);

    const parts: string[] = [];
    const trimmedStdout = stdout.trimEnd();
    const trimmedStderr = stderr.trimEnd();

    if (trimmedStdout) {
      parts.push(trimmedStdout);
    }
    if (trimmedStderr) {
      parts.push(trimmedStderr);
    }

    if (exitCode !== 0) {
      const isRedundant =
        !semantic.message ||
        semantic.message.toLowerCase().includes(`exit code ${exitCode}`);
      const semanticNote = !isRedundant && semantic.message ? ` (${semantic.message})` : "";
      parts.push(`Exit code ${exitCode}${semanticNote}`);
    }

    const rawOutputText = parts.join("\n");

    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText || "(no output)"),
      mimeType: "text/plain",
      artifactKind: "log",
      llmContent: {
        stdout: stdout.trimEnd(),
        stderr: stderr.trimEnd(),
        exit_code: exitCode,
        is_error: semantic.isError,
        semantic_message: semantic.message ?? null,
        interrupted: false,
        background_task_id: null,
        cwd: workingDirectory,
        cwd_mode: input.cwd_mode ?? "workspace_root",
        dangerously_disable_sandbox: input.dangerouslyDisableSandbox ?? false,
        no_output_expected: false
      },
      buildPersistedLlmContent: (persisted) => ({
        stdout: null,
        stderr: null,
        exit_code: exitCode,
        is_error: semantic.isError,
        semantic_message: semantic.message ?? null,
        interrupted: false,
        background_task_id: null,
        cwd: workingDirectory,
        cwd_mode: input.cwd_mode ?? "workspace_root",
        dangerously_disable_sandbox: input.dangerouslyDisableSandbox ?? false,
        no_output_expected: false,
        persisted_output: {
          artifact_id: persisted.artifactId,
          path: persisted.storageUri,
          size_bytes: persisted.sizeBytes
        },
        preview: persisted.preview
      })
    };
  }
});
