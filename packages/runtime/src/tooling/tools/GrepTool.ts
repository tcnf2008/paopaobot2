import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { promisify } from "node:util";
import path from "node:path";
import { buildTool } from "../buildTool.ts";
import { getSyncedEnvironment } from "../shellEnvironment.ts";
import {
  coerceOptionalBoolean,
  coerceOptionalInteger,
  coerceOptionalString,
  compileGlobMatcher,
  coerceRequiredString,
  ensureExistingFileOrDirectory,
  ensurePathInsideWorkspace,
  listFilesRecursively,
  parseOptionalInt,
  tokenizeArgs,
  truncatePreview
} from "../common.ts";

const execFileAsync = promisify(execFile);
const TYPE_EXTENSION_MAP: Record<string, string[]> = {
  ts: [".ts", ".tsx", ".cts", ".mts"],
  js: [".js", ".jsx", ".cjs", ".mjs"],
  json: [".json"],
  md: [".md", ".mdx"],
  css: [".css", ".scss", ".sass", ".less"],
  html: [".html", ".htm"],
  yaml: [".yaml", ".yml"]
};

function matchesTypeFilter(filePath: string, type?: string): boolean {
  if (!type) {
    return true;
  }

  const extension = path.extname(filePath).toLowerCase();
  const allowedExtensions = TYPE_EXTENSION_MAP[type] ?? [`.${type.toLowerCase()}`];
  return allowedExtensions.includes(extension);
}

function buildSearchRegExp(pattern: string, ignoreCase: boolean, multiline: boolean): RegExp {
  const flags = `g${ignoreCase ? "i" : ""}${multiline ? "s" : "m"}`;
  return new RegExp(pattern, flags);
}

async function grepWithFallback(
  input: GrepToolInput,
  searchTarget: string,
  searchTargetKind: "file" | "directory"
): Promise<string> {
  const allCandidateFiles = searchTargetKind === "file"
    ? [searchTarget]
    : await listFilesRecursively(searchTarget);
  const globMatcher = input.glob ? compileGlobMatcher(input.glob) : null;
  const candidateFiles = allCandidateFiles.filter((filePath) => {
    if (!matchesTypeFilter(filePath, input.type)) {
      return false;
    }

    if (!globMatcher) {
      return true;
    }

    const relativePath = searchTargetKind === "file"
      ? path.basename(filePath)
      : path.relative(searchTarget, filePath);
    return globMatcher(relativePath);
  });

  const matcher = buildSearchRegExp(input.pattern, input["-i"] ?? false, input.multiline ?? false);
  const outputMode = input.output_mode ?? "content";
  const contextLines = input.context ?? input["-C"] ?? 0;
  const beforeContext = input["-B"] ?? contextLines;
  const afterContext = input["-A"] ?? contextLines;
  const outputLines: string[] = [];

  for (const filePath of candidateFiles) {
    try {
      const stat = await fs.stat(filePath);
      if (stat.size > 2 * 1024 * 1024) {
        continue;
      }
      const fd = await fs.open(filePath, "r");
      try {
        const sample = Buffer.alloc(Math.min(1024, stat.size));
        const { bytesRead } = await fd.read(sample, 0, sample.length, 0);
        if (sample.subarray(0, bytesRead).includes(0)) {
          continue;
        }
      } finally {
        await fd.close();
      }
    } catch {
      continue;
    }

    const text = await fs.readFile(filePath, "utf8");

    if (input.multiline) {
      const matches = Array.from(text.matchAll(matcher));
      if (matches.length === 0) {
        continue;
      }

      if (outputMode === "files_with_matches") {
        outputLines.push(filePath);
        continue;
      }

      if (outputMode === "count") {
        outputLines.push(`${filePath}:${matches.length}`);
        continue;
      }

      const firstMatch = matches[0];
      const preview = firstMatch[0].split(/\r?\n/)[0] ?? firstMatch[0];
      outputLines.push(`${filePath}:1:${preview}`);
      continue;
    }

    const lines = text.split(/\r?\n/);
    const matchedLineIndexes = new Set<number>();

    lines.forEach((line, index) => {
      matcher.lastIndex = 0;
      if (matcher.test(line)) {
        matchedLineIndexes.add(index);
      }
    });

    if (matchedLineIndexes.size === 0) {
      continue;
    }

    if (outputMode === "files_with_matches") {
      outputLines.push(filePath);
      continue;
    }

    if (outputMode === "count") {
      outputLines.push(`${filePath}:${matchedLineIndexes.size}`);
      continue;
    }

    const emittedIndexes = new Set<number>();
    for (const matchIndex of matchedLineIndexes) {
      const start = Math.max(0, matchIndex - beforeContext);
      const end = Math.min(lines.length - 1, matchIndex + afterContext);
      for (let lineIndex = start; lineIndex <= end; lineIndex += 1) {
        if (emittedIndexes.has(lineIndex)) {
          continue;
        }
        emittedIndexes.add(lineIndex);
        outputLines.push(`${filePath}:${lineIndex + 1}:${lines[lineIndex]}`);
      }
    }
  }

  return outputLines.join("\n");
}

type GrepOutputMode = "content" | "files_with_matches" | "count";

type GrepToolInput = {
  pattern: string;
  path?: string;
  glob?: string;
  output_mode?: GrepOutputMode;
  "-B"?: number;
  "-A"?: number;
  "-C"?: number;
  context?: number;
  "-n"?: boolean;
  "-i"?: boolean;
  type?: string;
  head_limit?: number;
  offset?: number;
  multiline?: boolean;
};

const GREP_TOOL_DESCRIPTION = `基于 ripgrep 的强力搜索工具，用于在 workspace 内检索内容。

用法：
- 做代码库搜索时，始终优先使用 Grep，而不是通过 Bash 运行 grep 或 rg。
- pattern 使用兼容 ripgrep 的正则语法。
- 提供 path 时，必须是 workspace 或当前 session 目录内的绝对路径。
- 在读取文件前，优先使用 glob 或 type 缩小搜索范围。
- output_mode 控制结果形态：content 返回匹配行，files_with_matches 只返回匹配文件路径，count 返回匹配数量。
- 对于大型结果集，用 head_limit 和 offset 做分页。
- 只有当 pattern 需要跨行匹配时，才设置 multiline: true。
- 常见工作流是：先用 Grep 找候选文件，再用 Read 精确读取所需片段。`;

function collectPattern(tokens: string[]): { pattern: string; remaining: string[] } | null {
  const flagStart = tokens.findIndex((token) => token.startsWith("-"));
  if (flagStart === 0) {
    return null;
  }

  if (flagStart === -1) {
    return {
      pattern: tokens.join(" "),
      remaining: []
    };
  }

  return {
    pattern: tokens.slice(0, flagStart).join(" "),
    remaining: tokens.slice(flagStart)
  };
}

export const GrepTool = buildTool({
  name: "Grep",
  description: GREP_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      pattern: {
        type: "string",
        description:
          "要在文件内容中搜索的 ripgrep 兼容正则或纯文本模式。"
      },
      path: {
        type: "string",
        description:
          "要搜索的绝对文件或目录路径。省略时默认为 workspace root。"
      },
      glob: {
        type: "string",
        description:
          "可选的 glob 过滤条件，例如 '*.js' 或 '**/*.tsx'，用于缩小被搜索的文件范围。"
      },
      output_mode: {
        type: "string",
        enum: ["content", "files_with_matches", "count"],
        description:
          "结果形态。content 返回匹配行，files_with_matches 只返回匹配文件路径，count 返回匹配数量。"
      },
      "-B": {
        type: "integer",
        minimum: 0,
        description:
          "每个匹配前要展示的上下文行数。只有 output_mode 为 content 时才有意义。"
      },
      "-A": {
        type: "integer",
        minimum: 0,
        description:
          "每个匹配后要展示的上下文行数。只有 output_mode 为 content 时才有意义。"
      },
      "-C": {
        type: "integer",
        minimum: 0,
        description:
          "每个匹配前后都要展示的上下文行数。是 context 的别名。"
      },
      context: {
        type: "integer",
        minimum: 0,
        description:
          "每个匹配前后都要展示的上下文行数。只有 output_mode 为 content 时才有意义。"
      },
      "-n": {
        type: "boolean",
        description:
          "是否在 content 结果中包含行号。对于 files_with_matches 会被忽略。"
      },
      "-i": {
        type: "boolean",
        description: "是否进行大小写不敏感搜索。"
      },
      type: {
        type: "string",
        description:
          "ripgrep 文件类型过滤器，例如 'ts'、'py' 或 'rust'。可行时优先用它，而不是宽泛的 glob。"
      },
      head_limit: {
        type: "integer",
        minimum: 1,
        description:
          "应用 offset 之后，最多返回多少条结果行或文件项。此 runtime 中默认值为 50。"
      },
      offset: {
        type: "integer",
        minimum: 0,
        description:
          "在应用 head_limit 之前跳过前 N 条结果行或文件项。适合分页。"
      },
      multiline: {
        type: "boolean",
        description:
          "当 pattern 需要跨越多行边界时开启多行匹配。普通单行搜索时保持 false。"
      }
    },
    required: ["pattern"]
  },
  maxResultSizeChars: 20_000,
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  parseCommand(argsText, context): GrepToolInput | null {
    const tokens = tokenizeArgs(argsText);
    const patternTokens = collectPattern(tokens);
    if (!patternTokens || !patternTokens.pattern) {
      return null;
    }

    const input: GrepToolInput = {
      pattern: patternTokens.pattern
    };

    for (let index = 0; index < patternTokens.remaining.length; index += 1) {
      const token = patternTokens.remaining[index];

      if (token === "--path") {
        input.path = ensurePathInsideWorkspace(
          context.workspaceRoot,
          patternTokens.remaining[index + 1] ?? "",
          context.accessPermission,
          { allowedRoots: context.allowedRoots }
        );
        index += 1;
        continue;
      }
      if (token === "--glob") {
        input.glob = patternTokens.remaining[index + 1];
        index += 1;
        continue;
      }
      if (token === "--output-mode") {
        const mode = patternTokens.remaining[index + 1] as GrepOutputMode | undefined;
        if (!mode || !["content", "files_with_matches", "count"].includes(mode)) {
          throw new Error("--output-mode must be one of: content, files_with_matches, count.");
        }
        input.output_mode = mode;
        index += 1;
        continue;
      }
      if (token === "--head-limit") {
        input.head_limit = parseOptionalInt(patternTokens.remaining[index + 1], "--head-limit");
        index += 1;
        continue;
      }
      if (token === "--offset") {
        input.offset = parseOptionalInt(patternTokens.remaining[index + 1], "--offset");
        index += 1;
        continue;
      }
      if (token === "--type") {
        input.type = patternTokens.remaining[index + 1];
        index += 1;
        continue;
      }
      if (token === "--multiline") {
        input.multiline = true;
        continue;
      }
      if (token === "-n") {
        input["-n"] = true;
        continue;
      }
      if (token === "-i") {
        input["-i"] = true;
        continue;
      }
      if (token === "-A" || token === "-B" || token === "-C" || token === "--context") {
        const nextValue = parseOptionalInt(patternTokens.remaining[index + 1], token);
        if (token === "--context") {
          input.context = nextValue;
        } else {
          input[token] = nextValue;
        }
        index += 1;
        continue;
      }

      throw new Error(`Unsupported Grep flag: ${token}`);
    }

    if (input.path) {
      ensureExistingFileOrDirectory(input.path);
    }

    return input;
  },
  normalizeInput(input, context): GrepToolInput {
    const outputMode = coerceOptionalString(input.output_mode, "output_mode") as
      | GrepOutputMode
      | undefined;

    if (outputMode && !["content", "files_with_matches", "count"].includes(outputMode)) {
      throw new Error("output_mode must be one of: content, files_with_matches, count.");
    }

    return {
      pattern: coerceRequiredString(input.pattern, "pattern"),
      path: input.path
        ? ensurePathInsideWorkspace(
          context.workspaceRoot,
          coerceRequiredString(input.path, "path"),
          context.accessPermission,
          { allowedRoots: context.allowedRoots }
        )
        : undefined,
      glob: coerceOptionalString(input.glob, "glob"),
      output_mode: outputMode,
      "-B": coerceOptionalInteger(input["-B"], "-B"),
      "-A": coerceOptionalInteger(input["-A"], "-A"),
      "-C": coerceOptionalInteger(input["-C"], "-C"),
      context: coerceOptionalInteger(input.context, "context"),
      "-n": coerceOptionalBoolean(input["-n"], "-n"),
      "-i": coerceOptionalBoolean(input["-i"], "-i"),
      type: coerceOptionalString(input.type, "type"),
      head_limit: coerceOptionalInteger(input.head_limit, "head_limit"),
      offset: coerceOptionalInteger(input.offset, "offset"),
      multiline: coerceOptionalBoolean(input.multiline, "multiline")
    };
  },
  getInputSummary(input): string {
    const scope = input.path ? path.relative(process.cwd(), input.path) || input.path : ".";
    return `${JSON.stringify(input.pattern)} in ${scope}`;
  },
  getStepTitle(input): string {
    return `Search workspace for ${JSON.stringify(input.pattern)}`;
  },
  async execute(input, context): Promise<{
    rawOutputText: string;
    preview: string;
    mimeType: string;
    artifactKind: "tool_result";
    llmContent: Record<string, unknown>;
    buildPersistedLlmContent: (persisted: {
      artifactId: string;
      storageUri: string;
      sizeBytes: number;
      preview: string;
      previewSizeBytes: number;
    }) => Record<string, unknown>;
  }> {
    const searchTargets = input.path
      ? [input.path]
      : (context.workspaceRoots && context.workspaceRoots.length > 0
          ? context.workspaceRoots.filter((r) => fsSync.existsSync(r))
          : (context.workspaceRoot && fsSync.existsSync(context.workspaceRoot) ? [context.workspaceRoot] : []));

    if (searchTargets.length === 0) {
      return {
        rawOutputText: "",
        preview: "(no matches)",
        mimeType: "text/plain",
        artifactKind: "tool_result" as const,
        llmContent: {
          pattern: input.pattern,
          path: input.path ?? context.workspaceRoot,
          matches: [],
          applied_limit: input.head_limit ?? 50
        },
        buildPersistedLlmContent: ({ previewSizeBytes }) => ({
          pattern: input.pattern,
          path: input.path ?? context.workspaceRoot,
          matches: [],
          applied_limit: input.head_limit ?? 50,
          preview_size_bytes: previewSizeBytes
        })
      };
    }

    const primaryTarget = searchTargets[0];
    const searchTargetKind = ensureExistingFileOrDirectory(primaryTarget);

    const args: string[] = ["--color", "never"];
    if (searchTargetKind === "file" || searchTargets.length > 1) {
      args.push("--with-filename");
    }
    if (input.output_mode === "files_with_matches") {
      args.push("--files-with-matches");
    } else if (input.output_mode === "count") {
      args.push("--count");
    }
    if (input["-n"] ?? input.output_mode !== "files_with_matches") {
      args.push("--line-number");
    }
    if (input["-i"]) {
      args.push("--ignore-case");
    }
    const contextLines = input.context ?? input["-C"];
    if (typeof contextLines === "number") {
      args.push("--context", String(contextLines));
    }
    if (typeof input["-A"] === "number") {
      args.push("--after-context", String(input["-A"]));
    }
    if (typeof input["-B"] === "number") {
      args.push("--before-context", String(input["-B"]));
    }
    if (input.glob) {
      args.push("--glob", input.glob);
    }
    if (input.type) {
      args.push("--type", input.type);
    }
    if (input.multiline) {
      args.push("--multiline");
    }
    args.push("--", input.pattern, ...searchTargets);

    let stdout = "";

    try {
      const result = await execFileAsync("rg", args, {
        cwd: primaryTarget,
        env: getSyncedEnvironment(),
        signal: context.signal,
        maxBuffer: 8 * 1024 * 1024
      });
      stdout = result.stdout;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      if (failure.code === 1) {
        stdout = failure.stdout ?? "";
      } else {
        const fallbackResults: string[] = [];
        for (const target of searchTargets) {
          const kind = ensureExistingFileOrDirectory(target);
          const out = await grepWithFallback(input, target, kind);
          if (out.trim()) {
            fallbackResults.push(out.trimEnd());
          }
        }
        stdout = fallbackResults.join("\n");
      }
    }

    const rawLines = stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean);
    const offset = input.offset ?? 0;
    const headLimit = input.head_limit ?? 50;
    const slicedLines = rawLines.slice(offset, offset + headLimit);
    const outputMode = input.output_mode ?? "content";
    const outputText = slicedLines.join("\n");
    const filenames =
      outputMode === "content"
        ? Array.from(
            new Set(
              slicedLines
                .map((line) => {
                  const match = line.match(/^(.+?):\d+(?::|-)/);
                  return match?.[1] ?? line.split(":")[0];
                })
                .filter(Boolean)
            )
          )
        : slicedLines;

    return {
      rawOutputText: outputText,
      preview: truncatePreview(outputText || "(no matches)"),
      mimeType: "text/plain",
      artifactKind: "tool_result",
      llmContent: {
        mode: outputMode,
        num_files: filenames.length,
        filenames,
        content: outputMode === "content" ? outputText : undefined,
        num_lines: outputMode === "content" ? slicedLines.length : undefined,
        num_matches:
          outputMode === "count"
            ? rawLines.reduce((total, line) => {
                const count = Number(line.slice(line.lastIndexOf(":") + 1));
                return total + (Number.isFinite(count) ? count : 0);
              }, 0)
            : rawLines.length,
        applied_limit: headLimit,
        applied_offset: offset
      },
      buildPersistedLlmContent: (persisted) => ({
        mode: outputMode,
        num_files: filenames.length,
        filenames: filenames.slice(0, 200),
        applied_limit: headLimit,
        applied_offset: offset,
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
