import { exec, execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import { promisify } from "node:util";
import { buildTool } from "../buildTool.ts";
import { getSyncedEnvironment } from "../shellEnvironment.ts";
import { interpretCommandResult } from "./bashCommandSemantics.ts";
import {
  assertCommandWithinAccessPolicy,
  coerceOptionalBoolean,
  coerceOptionalInteger,
  coerceOptionalString,
  coerceRequiredString,
  tokenizeArgs,
  truncatePreview
} from "../common.ts";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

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
  command: string;
  timeout?: number;
  description?: string;
  cwd_mode?: "workspace_root" | "session_output" | "session_scratch" | "session_data";
  run_in_background?: boolean;
  dangerouslyDisableSandbox?: boolean;
};

const BASH_TOOL_DESCRIPTION = `在当前 workspace 内执行 shell 命令。

用法：
- 当 shell、git、构建、测试或其他命令行操作更适合用终端表达时，使用 Bash。
- command 应该是你要执行的精确 shell 命令。
- 默认会以 workspace root 作为当前工作目录执行。
- 当命令主要用于生成临时脚本或中间产物时，优先把 cwd_mode 设为 session_scratch。
- 当命令主要用于落最终交付文件时，优先把 cwd_mode 设为 session_output。
- 需要访问 runtime sidecar 数据时，才使用 cwd_mode=session_data。
- Bash 环境中会注入 \`PAOPAO_WORKSPACE_ROOT\`、\`PAOPAO_SESSION_OUTPUT_DIR\`、\`PAOPAO_SESSION_SCRATCH_DIR\`、\`PAOPAO_SESSION_DATA_DIR\`、\`PAOPAO_SESSION_DIR\`。
- 在 win32 上，这个工具实际通过 PowerShell 执行，而不是通过 GNU bash 执行。
- 因此在 win32 上只能使用 PowerShell 兼容命令；不要使用 \`find\`, \`head\`, \`tail\`, \`ls -la\`, \`grep\`, \`chmod\` 等 Unix-only 命令或 bash 专属语法。
- 在 win32 上优先使用 \`Get-ChildItem\`, \`Select-Object\`, \`Where-Object\`, \`Select-String\`, \`Get-Content\`, \`Set-Content\` 等 PowerShell 命令。
- 如果有帮助，可以用 description 记录一条简短、便于人理解的命令目的说明。
- 对可能运行较久的命令，用 timeout 限定时长。
- 不要通过追加 '&' 来后台执行。run_in_background 预留给未来支持，当前通常应保持未设置。
- 除非用户明确要求破坏性操作，否则优先使用非破坏性命令。
- 某些危险命令会被 runtime 阻止。`;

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
      command: {
        type: "string",
        description:
          "要执行的精确 shell 命令。默认在 workspace root 中运行；可通过 cwd_mode 切换到当前 session 的 output/scratch/data 目录。"
      },
      timeout: {
        type: "integer",
        minimum: 1,
        description:
          "可选的超时时间，单位毫秒。默认值为 60000 (60秒)。对于长时间运行的命令（如安装依赖、跑测试、构建等），请显式设置更大的超时数值（例如 300000）。"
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
          "为后台执行预留的字段。设置它时不要在 command 里使用 '&'。当前 runtime 还不支持后台 Bash 任务，因此通常保持未设置。"
      },
      dangerouslyDisableSandbox: {
        type: "boolean",
        description:
          "为未来 sandbox 控制预留的兼容字段。除非 runtime 策略明确要求，否则保持未设置。"
      }
    },
    required: ["command"]
  },
  maxResultSizeChars: 20_000,
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  parseCommand(argsText): BashToolInput | null {
    return parseBashCommand(argsText);
  },
  normalizeInput(input): BashToolInput {
    return {
      command: coerceRequiredString(input.command, "command"),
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
    const summary = input.description ? `${input.description}: ${input.command}` : input.command;
    return input.cwd_mode ? `${summary} [cwd_mode=${input.cwd_mode}]` : summary;
  },
  getStepTitle(input): string {
    return `Run shell command: ${input.command}`;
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
      input.command,
      context.workspaceRoot,
      context.accessPermission,
      {
        allowedRoots: context.allowedRoots,
        resolveRelativeTo: workingDirectory
      }
    );
    assertSafeBashCommand(input.command);

    if (input.run_in_background) {
      throw new Error("Background Bash execution is not implemented yet.");
    }

    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    const timeoutMs = input.timeout ?? 60_000;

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

    try {
      if (process.platform === "win32") {
        const shellPath = resolveWindowsShell();
        const result = await execFileAsync(
          shellPath,
          buildWindowsPowerShellArgs(shellPath, input.command),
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
        const result = await execAsync(input.command, {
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

    const semantic = interpretCommandResult(input.command, exitCode, stdout, stderr);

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
