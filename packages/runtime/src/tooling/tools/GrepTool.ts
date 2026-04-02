import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { buildTool } from "../buildTool.ts";
import {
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
  description:
    "Search for text in files inside the workspace using ripgrep-compatible parameters. file paths in results are absolute.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      pattern: { type: "string", description: "Regex or plain-text pattern to search for." },
      path: { type: "string", description: "Absolute workspace path to search under." },
      glob: { type: "string", description: "Optional glob filter, for example '**/*.ts'." },
      output_mode: {
        type: "string",
        enum: ["content", "files_with_matches", "count"],
        description: "Return matching content, filenames only, or just the count."
      },
      "-B": { type: "integer", minimum: 0, description: "Context lines before a match." },
      "-A": { type: "integer", minimum: 0, description: "Context lines after a match." },
      "-C": { type: "integer", minimum: 0, description: "Context lines around a match." },
      context: { type: "integer", minimum: 0, description: "Alias for -C." },
      "-n": { type: "boolean", description: "Include line numbers." },
      "-i": { type: "boolean", description: "Case-insensitive search." },
      type: { type: "string", description: "File type filter supported by ripgrep, like 'ts'." },
      head_limit: { type: "integer", minimum: 1, description: "Maximum matches or files returned." },
      offset: { type: "integer", minimum: 0, description: "Skip the first N matches or files." },
      multiline: { type: "boolean", description: "Enable multiline search mode." }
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
