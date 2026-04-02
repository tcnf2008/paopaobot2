import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { buildTool } from "../buildTool.ts";
import {
  coerceOptionalBoolean,
  coerceOptionalInteger,
  coerceOptionalString,
  coerceRequiredString,
  ensureExistingDirectory,
  ensurePathInsideWorkspace,
  parseOptionalInt,
  tokenizeArgs,
  truncatePreview
} from "../common.ts";

const execFileAsync = promisify(execFile);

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

const GREP_TOOL_DESCRIPTION = `A powerful search tool built on ripgrep for searching inside the workspace.

Usage:
- Always prefer Grep for codebase search tasks instead of running grep or rg through Bash.
- pattern uses ripgrep-compatible regex syntax.
- path must be an absolute workspace path when provided.
- Use glob or type to narrow the search scope before reading files.
- output_mode controls the result shape: content returns matching lines, files_with_matches returns only matching file paths, count returns match counts.
- Use head_limit and offset to page through large result sets.
- Use multiline: true only when the pattern needs to match across line boundaries.
- A common workflow is: Grep to find candidate files, then Read the exact file segments you need.`;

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
          "Ripgrep-compatible regex or plain-text pattern to search for in file contents."
      },
      path: {
        type: "string",
        description:
          "Absolute file or directory path to search under. Defaults to the workspace root when omitted."
      },
      glob: {
        type: "string",
        description:
          "Optional glob filter, for example '*.js' or '**/*.tsx', to narrow which files are searched."
      },
      output_mode: {
        type: "string",
        enum: ["content", "files_with_matches", "count"],
        description:
          "Result shape. content returns matching lines, files_with_matches returns matching file paths only, count returns match counts."
      },
      "-B": {
        type: "integer",
        minimum: 0,
        description:
          "Number of context lines to show before each match. Only meaningful when output_mode is content."
      },
      "-A": {
        type: "integer",
        minimum: 0,
        description:
          "Number of context lines to show after each match. Only meaningful when output_mode is content."
      },
      "-C": {
        type: "integer",
        minimum: 0,
        description:
          "Number of context lines to show before and after each match. Alias of context."
      },
      context: {
        type: "integer",
        minimum: 0,
        description:
          "Number of context lines to show before and after each match. Only meaningful when output_mode is content."
      },
      "-n": {
        type: "boolean",
        description:
          "Whether to include line numbers in content results. Ignored for files_with_matches."
      },
      "-i": {
        type: "boolean",
        description: "Whether to perform a case-insensitive search."
      },
      type: {
        type: "string",
        description:
          "Ripgrep file type filter such as 'ts', 'py', or 'rust'. Use this instead of a broad glob when possible."
      },
      head_limit: {
        type: "integer",
        minimum: 1,
        description:
          "Maximum number of result lines or file entries to return after applying offset. Defaults to 50 in this runtime."
      },
      offset: {
        type: "integer",
        minimum: 0,
        description:
          "Skip the first N result lines or file entries before applying head_limit. Useful for pagination."
      },
      multiline: {
        type: "boolean",
        description:
          "Enable multiline matching when the pattern needs to span line boundaries. Leave false for normal single-line searches."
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
        input.path = ensurePathInsideWorkspace(context.workspaceRoot, patternTokens.remaining[index + 1] ?? "");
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
      ensureExistingDirectory(input.path);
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
        ? ensurePathInsideWorkspace(context.workspaceRoot, coerceRequiredString(input.path, "path"))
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
    const searchRoot = input.path ?? context.workspaceRoot;
    ensureExistingDirectory(searchRoot);

    const args: string[] = ["--color", "never"];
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
    args.push(input.pattern, searchRoot);

    let stdout = "";

    try {
      const result = await execFileAsync("rg", args, {
        cwd: context.workspaceRoot,
        maxBuffer: 8 * 1024 * 1024
      });
      stdout = result.stdout;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      if (failure.code === 1) {
        stdout = failure.stdout ?? "";
      } else {
        throw new Error(failure.stderr?.trim() || "Grep execution failed.");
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
        ? Array.from(new Set(slicedLines.map((line) => line.split(":")[0]).filter(Boolean)))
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
        num_matches: outputMode === "count" ? outputText : rawLines.length,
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
