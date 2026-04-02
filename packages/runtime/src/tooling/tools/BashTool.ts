import { exec } from "node:child_process";
import { promisify } from "node:util";
import { buildTool } from "../buildTool.ts";
import { tokenizeArgs, truncatePreview } from "../common.ts";

const execAsync = promisify(exec);

type BashToolInput = {
  command: string;
  timeout?: number;
  description?: string;
  run_in_background?: boolean;
  dangerouslyDisableSandbox?: boolean;
};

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

export const BashTool = buildTool({
  name: "Bash",
  description:
    "Execute a shell command inside the current workspace. Use command plus optional timeout, description, or run_in_background.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      command: { type: "string", description: "The shell command to execute." },
      timeout: {
        type: "integer",
        minimum: 1,
        description: "Optional timeout in milliseconds."
      },
      description: {
        type: "string",
        description: "Human-readable explanation of why the command is being run."
      },
      run_in_background: {
        type: "boolean",
        description: "Whether the command should be started in the background."
      },
      dangerouslyDisableSandbox: {
        type: "boolean",
        description: "Compatibility field reserved for future sandbox control."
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
    assertSafeBashCommand(input.command);

    if (input.run_in_background) {
      throw new Error("Background Bash execution is not implemented yet.");
    }

    const result = await execAsync(input.command, {
      cwd: context.workspaceRoot,
      timeout: input.timeout ?? 15_000,
      maxBuffer: 8 * 1024 * 1024,
      shell: "/bin/zsh"
    });

    const rawOutputText = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join("\n");

    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText || "(no output)"),
      mimeType: "text/plain",
      artifactKind: "log",
      llmContent: {
        stdout: result.stdout.trimEnd(),
        stderr: result.stderr.trimEnd(),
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
