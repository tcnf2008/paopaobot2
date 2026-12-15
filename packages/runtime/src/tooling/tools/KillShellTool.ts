import { buildTool } from "../buildTool.ts";
import { bashProcessManager } from "../bashProcessManager.ts";
import { coerceRequiredString, truncatePreview } from "../common.ts";

type KillShellToolInput = {
  process_id: string;
};

const KILL_SHELL_TOOL_DESCRIPTION = `终止由 Bash(run_in_background=true) 启动的后台进程。

用法：
- 传入需要终止的后台进程 process_id。
- 不确定 process_id 时，可先调用 BashOutput（不传参数）列出当前后台进程。`;

export const KillShellTool = buildTool({
  name: "KillShell",
  description: KILL_SHELL_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["process_id"],
    properties: {
      process_id: {
        type: "string",
        description: "要终止的后台进程 ID。"
      }
    }
  },
  maxResultSizeChars: 10_000,
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  parseCommand(argsText): KillShellToolInput | null {
    const trimmed = argsText.trim();
    if (!trimmed) {
      return null;
    }
    return { process_id: trimmed };
  },
  normalizeInput(input): KillShellToolInput {
    return {
      process_id: coerceRequiredString(input.process_id, "process_id")
    };
  },
  getInputSummary(input): string {
    return `Kill process: ${input.process_id}`;
  },
  getStepTitle(input): string {
    return `Kill background process: ${input.process_id}`;
  },
  async execute(input) {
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
        process_id: input.process_id,
        success
      },
      buildPersistedLlmContent: () => ({
        process_id: input.process_id,
        success
      })
    };
  }
});
