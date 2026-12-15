import { buildTool } from "../buildTool.ts";
import { bashProcessManager } from "../bashProcessManager.ts";
import { coerceOptionalString, truncatePreview } from "../common.ts";

type BashOutputToolInput = {
  process_id?: string;
};

const BASH_OUTPUT_TOOL_DESCRIPTION = `查看由 Bash(run_in_background=true) 启动的后台进程列表或输出。

用法：
- 传入 process_id 时，返回该后台进程的运行状态和最新输出。
- 不传 process_id 时，列出当前会话中所有托管的后台进程。
- 如需终止后台进程，请使用 KillShell 工具。`;

export const BashOutputTool = buildTool({
  name: "BashOutput",
  description: BASH_OUTPUT_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      process_id: {
        type: "string",
        description: "可选的后台进程 ID（由 Bash 启动后台任务时返回）。不传则列出当前所有后台进程。"
      }
    }
  },
  maxResultSizeChars: 20_000,
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  parseCommand(argsText): BashOutputToolInput | null {
    const trimmed = argsText.trim();
    if (!trimmed) {
      return {};
    }
    return { process_id: trimmed };
  },
  normalizeInput(input): BashOutputToolInput {
    return {
      process_id: coerceOptionalString(input.process_id, "process_id")
    };
  },
  getInputSummary(input): string {
    return input.process_id
      ? `Poll output for process: ${input.process_id}`
      : "List background processes";
  },
  getStepTitle(input): string {
    return input.process_id
      ? `Get background output: ${input.process_id}`
      : "List background processes";
  },
  async execute(input, context) {
    if (!input.process_id) {
      const processes = bashProcessManager.listProcesses(context.sessionId);
      const rawOutputText =
        processes.length === 0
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
          mode: "list",
          processes
        },
        buildPersistedLlmContent: () => ({
          mode: "list",
          processes
        })
      };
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
        mode: "get_output",
        process_id: proc.record.id,
        pid: proc.record.pid,
        status: proc.record.status,
        runtime_duration_ms: proc.runtimeDurationMs,
        output: proc.recentOutput
      },
      buildPersistedLlmContent: (persisted) => ({
        mode: "get_output",
        process_id: proc.record.id,
        status: proc.record.status,
        runtime_duration_ms: proc.runtimeDurationMs,
        output_artifact_uri: persisted.storageUri,
        output_preview: truncatePreview(proc.recentOutput, 1_500)
      })
    };
  }
});
