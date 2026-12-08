import { buildTool } from "../buildTool.ts";
import { coerceOptionalString, coerceRequiredString } from "../common.ts";

type SkillRunInput = {
  skill_id: string;
  script_path: string;
  args?: string[];
};

function normalizeArgs(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error("args must be an array of strings.");
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

export const SkillRunTool = buildTool({
  name: "SkillRun",
  description:
    "受控执行某个 skill 的 scripts/ 目录下脚本资源。脚本默认在当前 session 的 scratch 目录中执行，并可通过环境变量获取 output/data 目录。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      skill_id: {
        type: "string",
        description: "skill id。"
      },
      script_path: {
        type: "string",
        description: "skill 内部脚本相对路径，通常位于 scripts/ 下。"
      },
      args: {
        type: "array",
        items: {
          type: "string"
        },
        description: "传递给脚本的参数。"
      }
    },
    required: ["skill_id", "script_path"]
  },
  maxResultSizeChars: 20_000,
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): SkillRunInput {
    const scriptPath = coerceRequiredString(input.script_path, "script_path");
    if (!scriptPath.startsWith("scripts/")) {
      throw new Error("script_path must point inside scripts/.");
    }

    return {
      skill_id: coerceRequiredString(input.skill_id, "skill_id"),
      script_path: scriptPath,
      args: normalizeArgs(input.args)
    };
  },
  getInputSummary(input) {
    return `${input.skill_id} ${input.script_path}`;
  },
  getStepTitle(input) {
    return `Run skill script ${input.script_path}`;
  },
  async execute(input, context) {
    if (!context.runSkillScript || !context.sessionId || !context.workspaceId) {
      throw new Error("Skill script execution is not available in this runtime.");
    }

    const result = await context.runSkillScript({
      workspaceRoot: context.workspaceRoot,
      sessionId: context.sessionId,
      skillId: input.skill_id,
      scriptPath: input.script_path,
      args: input.args,
      signal: context.signal
    });
    context.activateSkill?.({
      rootPath: context.workspaceRoot,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId,
      skillId: input.skill_id,
      triggerMode: "manual",
      selectionReasons: ["Executed via SkillRun."]
    });
    context.recordSkillLoad?.({
      rootPath: context.workspaceRoot,
      sessionId: context.sessionId,
      skillId: input.skill_id,
      loadLevel: "resource",
      loadedResourcePaths: [input.script_path]
    });

    const rawOutputText = [
      `command: ${result.command}`,
      `cwd: ${result.cwd}`,
      `exit_code: ${result.exitCode}`,
      result.stdout ? `stdout:\n${result.stdout}` : null,
      result.stderr ? `stderr:\n${result.stderr}` : null
    ]
      .filter(Boolean)
      .join("\n\n");

    return {
      rawOutputText,
      preview: rawOutputText.slice(0, 2_000),
      mimeType: "text/plain",
      artifactKind: "log" as const,
      llmContent: {
        skill_id: input.skill_id,
        script_path: input.script_path,
        args: input.args ?? [],
        command: result.command,
        cwd: result.cwd,
        exit_code: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr
      }
    };
  }
});
