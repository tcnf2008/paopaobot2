import { exec, execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { buildTool } from "../buildTool.ts";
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
  run_in_background?: boolean;
  dangerouslyDisableSandbox?: boolean;
};

const BASH_TOOL_DESCRIPTION = `Execute a shell command inside the current workspace.

Usage:
- Use Bash for shell, git, build, test, and other command-line operations that are better expressed as terminal commands.
- command should be the exact shell command to run.
- The command runs with the workspace root as the current working directory.
- Use description to record a short human-readable reason for the command when helpful.
- Use timeout to bound long-running commands.
- Do not append '&' for background execution. The run_in_background field is reserved for future support and should normally be left unset for now.
- Prefer non-destructive commands unless the user has clearly asked for a destructive operation.
- Some dangerous commands are blocked by the runtime.`;

function parseBashCommand(argsText: string): BashToolInput | null {
  const trimmed = argsText.trim();
  if (!trimmed) {
    return null;
  }

  const tokens = tokenizeArgs(trimmed);
  let timeout: number | undefined;
  let description: string | undefined;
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
    run_in_background: runInBackground || undefined,
    dangerouslyDisableSandbox: disableSandbox || undefined
  };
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
  const commandText = `${utf8Prelude}; ${command}`;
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
          "The exact shell command to execute in the workspace root."
      },
      timeout: {
        type: "integer",
        minimum: 1,
        description:
          "Optional timeout in milliseconds. Use this to bound long-running commands."
      },
      description: {
        type: "string",
        description:
          "Short active-voice description of what the command does. Keep it brief for simple commands and use it when the shell command would be hard to understand at a glance."
      },
      run_in_background: {
        type: "boolean",
        description:
          "Reserved for background execution. Do not use '&' in command when setting this. This runtime does not execute background tasks yet, so normally leave it unset."
      },
      dangerouslyDisableSandbox: {
        type: "boolean",
        description:
          "Compatibility field reserved for future sandbox control. Leave unset unless runtime policy explicitly requires it."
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
      run_in_background: coerceOptionalBoolean(input.run_in_background, "run_in_background"),
      dangerouslyDisableSandbox: coerceOptionalBoolean(
        input.dangerouslyDisableSandbox,
        "dangerouslyDisableSandbox"
      )
    };
  },
  getInputSummary(input): string {
    return input.description ? `${input.description}: ${input.command}` : input.command;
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
    assertCommandWithinAccessPolicy(
      input.command,
      context.workspaceRoot,
      context.accessPermission
    );
    assertSafeBashCommand(input.command);

    if (input.run_in_background) {
      throw new Error("Background Bash execution is not implemented yet.");
    }

    let stdout = "";
    let stderr = "";

    if (process.platform === "win32") {
      const shellPath = resolveWindowsShell();
      const result = await execFileAsync(
        shellPath,
        buildWindowsPowerShellArgs(shellPath, input.command),
        {
          cwd: context.workspaceRoot,
          timeout: input.timeout ?? 15_000,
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
        timeout: input.timeout ?? 15_000,
        maxBuffer: 8 * 1024 * 1024,
        shell: resolveShell()
      });
      stdout = result.stdout;
      stderr = result.stderr;
    }

    const rawOutputText = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");

    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText || "(no output)"),
      mimeType: "text/plain",
      artifactKind: "log",
      llmContent: {
        stdout: stdout.trimEnd(),
        stderr: stderr.trimEnd(),
        interrupted: false,
        background_task_id: null,
        dangerously_disable_sandbox: input.dangerouslyDisableSandbox ?? false,
        no_output_expected: false
      },
      buildPersistedLlmContent: (persisted) => ({
        stdout: null,
        stderr: null,
        interrupted: false,
        background_task_id: null,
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
