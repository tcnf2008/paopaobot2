import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import path from "node:path";
import { buildTool } from "../buildTool.ts";
import { getSyncedEnvironment } from "../shellEnvironment.ts";
import {
  coerceOptionalInteger,
  coerceOptionalString,
  coerceRequiredString,
  compileGlobMatcher,
  ensurePathInsideWorkspace,
  listFilesRecursively,
  truncatePreview
} from "../common.ts";

const execFileAsync = promisify(execFile);

async function listFilesWithFallback(root: string, pattern?: string): Promise<string[]> {
  const allFiles = await listFilesRecursively(root);
  if (!pattern) {
    return allFiles;
  }

  const matches = compileGlobMatcher(pattern);
  return allFiles.filter((filePath) => matches(path.relative(root, filePath)));
}

type GlobToolInput = {
  pattern?: string;
  path?: string;
  head_limit?: number;
  offset?: number;
};

export const GlobTool = buildTool({
  name: "Glob",
  description: `列出 workspace 文件，并支持可选的 glob 过滤。

用法：
- 当你在读取或编辑前需要先找到候选文件路径时，优先使用 Glob。
- pattern 接受 ripgrep --glob 语法，例如 '*.ts' 或 '**/*.tsx'。
- path 可以把搜索根目录缩小到 workspace 或当前 session 目录中的某个子目录。
- 大型文件列表使用 offset 和 head_limit 分页。`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["pattern"],
    properties: {
      pattern: {
        type: "string",
        description: "必填的 glob 模式，例如 '*.ts' 或 '**/*.md'。"
      },
      path: {
        type: "string",
        description: "可选的绝对 workspace 目录，作为搜索起点。"
      },
      head_limit: {
        type: "integer",
        minimum: 1,
        description: "最多返回多少条文件路径。默认值为 200。"
      },
      offset: {
        type: "integer",
        minimum: 0,
        description: "在应用 head_limit 前先跳过前 N 条文件路径。"
      }
    }
  },
  maxResultSizeChars: 20_000,
  isReadOnly: true,
  parseCommand(argsText): GlobToolInput | null {
    const trimmed = argsText.trim();
    if (!trimmed) {
      return {};
    }

    return {
      pattern: trimmed
    };
  },
  normalizeInput(input, context): GlobToolInput {
    return {
      pattern: coerceRequiredString(input.pattern, "pattern"),
      path: input.path
        ? ensurePathInsideWorkspace(
          context.workspaceRoot,
          coerceOptionalString(input.path, "path") ?? "",
          context.accessPermission,
          { allowedRoots: context.allowedRoots }
        )
        : undefined,
      head_limit: coerceOptionalInteger(input.head_limit, "head_limit"),
      offset: coerceOptionalInteger(input.offset, "offset")
    };
  },
  getInputSummary(input): string {
    return input.pattern ? `files matching ${JSON.stringify(input.pattern)}` : "workspace files";
  },
  getStepTitle(input): string {
    return input.pattern ? `Find files matching ${input.pattern}` : "List workspace files";
  },
  async execute(input, context) {
    const args = ["--files"];
    if (input.pattern) {
      args.push("--glob", input.pattern);
    }

    const rootsToScan = input.path
      ? [input.path]
      : (context.workspaceRoots && context.workspaceRoots.length > 0
          ? context.workspaceRoots.filter((r) => fs.existsSync(r))
          : [context.workspaceRoot]);

    const validRoots = rootsToScan.filter((root) => fs.existsSync(root));
    const scanPromises = validRoots.map(async (root) => {
      try {
        const result = await execFileAsync("rg", args, {
          cwd: root,
          env: getSyncedEnvironment(),
          signal: context.signal,
          maxBuffer: 8 * 1024 * 1024
        });

        return result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((relativePath) => path.resolve(root, relativePath));
      } catch {
        return await listFilesWithFallback(root, input.pattern);
      }
    });

    const scannedResults = await Promise.all(scanPromises);
    const collectedFiles: string[] = scannedResults.flat();

    const allLines = Array.from(new Set(collectedFiles));

    const offset = input.offset ?? 0;
    const headLimit = input.head_limit ?? 200;
    const filePaths = allLines.slice(offset, offset + headLimit);
    const outputText = filePaths.join("\n");

    return {
      rawOutputText: outputText,
      preview: truncatePreview(outputText || "(no files)"),
      mimeType: "text/plain",
      artifactKind: "tool_result" as const,
      llmContent: {
        files: filePaths,
        count: filePaths.length,
        total_count: allLines.length,
        truncated: offset + filePaths.length < allLines.length,
        applied_limit: headLimit,
        applied_offset: offset
      }
    };
  }
});
