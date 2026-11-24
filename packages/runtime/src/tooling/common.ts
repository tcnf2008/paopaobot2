import fs from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  getTranscriptMessageMetadata,
  getTranscriptToolName,
  type AppAccessPermission,
  type TranscriptMessageSnapshot
} from "@paopao/shared";

export function truncatePreview(value: string, maxChars = 800): string {
  if (value.length <= maxChars) {
    return value;
  }

  return `${value.slice(0, maxChars - 1)}…`;
}

export function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];

    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (current) {
    tokens.push(current);
  }

  return tokens;
}

export function parseOptionalInt(value: string | undefined, flagName: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flagName} expects an integer.`);
  }

  return parsed;
}

export function coerceRequiredString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }

  return value.trim();
}

export function coerceOptionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  return coerceRequiredString(value, fieldName);
}

export function coerceOptionalInteger(value: unknown, fieldName: string): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }

  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  throw new Error(`${fieldName} must be an integer.`);
}

export function coerceOptionalBoolean(value: unknown, fieldName: string): boolean | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    if (value === "true") {
      return true;
    }
    if (value === "false") {
      return false;
    }
  }

  throw new Error(`${fieldName} must be a boolean.`);
}

export function splitLeadingCommand(prompt: string): { commandName: string; argsText: string } | null {
  const trimmed = prompt.trim();
  if (!trimmed) {
    return null;
  }

  const match = /^(\S+)(?:\s+(.*))?$/s.exec(trimmed);
  if (!match) {
    return null;
  }

  return {
    commandName: match[1],
    argsText: match[2] ?? ""
  };
}

export function ensurePathInsideWorkspace(
  workspaceRoot: string,
  targetPath: string,
  accessPermission: AppAccessPermission = "workspace_only",
  options: {
    allowedRoots?: readonly string[];
    resolveRelativeTo?: string;
  } = {}
): string {
  const baseRoot = path.resolve(options.resolveRelativeTo ?? workspaceRoot);
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseRoot, targetPath);
  if (accessPermission === "full_disk_access") {
    return resolved;
  }

  const allowedRoots = [...new Set([
    path.resolve(workspaceRoot),
    ...(options.allowedRoots ?? []).map((root) => path.resolve(root))
  ])];
  const isAllowed = allowedRoots.some((root) => {
    const relative = path.relative(root, resolved);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });

  if (!isAllowed) {
    throw new Error(`Path is outside the workspace or allowed session directories: ${targetPath}`);
  }

  return resolved;
}

function collectSuspiciousShellPaths(command: string): string[] {
  const candidates = new Set<string>();
  const absoluteUnixPathPattern = /(^|[\s"'`=:(|&;>])((?:\/|~\/)[^\s"'`|&;()<>{}]+)/g;
  for (const match of command.matchAll(absoluteUnixPathPattern)) {
    const candidate = match[2]?.trim();
    if (candidate) {
      candidates.add(candidate);
    }
  }

  const parentTraversalPattern = /(^|[\s"'`=:(|&;>])(\.\.(?:\/|\\)[^\s"'`|&;()<>{}]*)/g;
  for (const match of command.matchAll(parentTraversalPattern)) {
    const candidate = match[2]?.trim();
    if (candidate) {
      candidates.add(candidate);
    }
  }

  return [...candidates];
}

export function assertCommandWithinAccessPolicy(
  command: string,
  workspaceRoot: string,
  accessPermission: AppAccessPermission,
  options: {
    allowedRoots?: readonly string[];
    resolveRelativeTo?: string;
  } = {}
): void {
  if (accessPermission === "full_disk_access") {
    return;
  }

  const suspiciousPaths = collectSuspiciousShellPaths(command);
  for (const candidate of suspiciousPaths) {
    const normalizedCandidate = candidate.startsWith("~/")
      ? path.join(process.env.HOME ?? "", candidate.slice(2))
      : candidate;
    ensurePathInsideWorkspace(workspaceRoot, normalizedCandidate, accessPermission, options);
  }
}

export function ensureExistingFile(absolutePath: string): void {
  const stats = fs.statSync(absolutePath, { throwIfNoEntry: false });

  if (!stats) {
    throw new Error(`File not found: ${absolutePath}`);
  }

  if (!stats.isFile()) {
    throw new Error(`Path is not a file: ${absolutePath}`);
  }
}

export function ensureExistingDirectory(absolutePath: string): void {
  const stats = fs.statSync(absolutePath, { throwIfNoEntry: false });

  if (!stats) {
    throw new Error(`Directory not found: ${absolutePath}`);
  }

  if (!stats.isDirectory()) {
    throw new Error(`Path is not a directory: ${absolutePath}`);
  }
}

export function ensureExistingFileOrDirectory(
  absolutePath: string
): "file" | "directory" {
  const stats = fs.statSync(absolutePath, { throwIfNoEntry: false });

  if (!stats) {
    throw new Error(`Path not found: ${absolutePath}`);
  }

  if (stats.isFile()) {
    return "file";
  }

  if (stats.isDirectory()) {
    return "directory";
  }

  throw new Error(`Path is neither a file nor a directory: ${absolutePath}`);
}

const IGNORED_DIRECTORY_NAMES = new Set([".git", "node_modules", ".paopao"]);

export async function listFilesRecursively(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const filePaths: string[] = [];

  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORY_NAMES.has(entry.name)) {
        continue;
      }
      filePaths.push(...(await listFilesRecursively(entryPath)));
      continue;
    }

    if (entry.isFile()) {
      filePaths.push(entryPath);
    }
  }

  return filePaths;
}

export function simpleGlobToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[|\\{}()[\]^$+?.]/g, "\\$&")
    .replace(/\\{([^{}]+)\\}/g, (_, inner) => `(?:${inner.split(",").join("|")})`)
    .replace(/\*\*\//g, "__DOUBLE_STAR_SLASH__")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR_SLASH__/g, "(?:.*/)?")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/**
 * Compile a glob pattern once into a reusable matcher. The matcher tests the
 * full relative path and, when the pattern contains no "/", also the basename.
 * Compile once per pattern and reuse across many files instead of recompiling
 * the RegExp on every file (the previous matchesGlobPattern recompiled per
 * call inside its filter loop).
 */
export function compileGlobMatcher(pattern: string): (relativePath: string) => boolean {
  const normalizedPattern = pattern.replace(/\\/g, "/");
  const regExp = simpleGlobToRegExp(normalizedPattern);
  const checkBasename = !normalizedPattern.includes("/");

  return (relativePath: string) => {
    const normalizedPath = relativePath.replace(/\\/g, "/");
    if (regExp.test(normalizedPath)) {
      return true;
    }
    if (checkBasename) {
      return regExp.test(path.posix.basename(normalizedPath));
    }
    return false;
  };
}

export type ReadFilePayload = {
  file_path?: unknown;
  content?: unknown;
  content_sha?: unknown;
  start_line?: unknown;
  num_lines?: unknown;
  total_lines?: unknown;
  read_mode?: unknown;
  is_full_file?: unknown;
};

export type ReadSnapshot = {
  content: string;
  contentSha?: string;
  totalLines: number;
  numLines: number;
  startLine: number;
  readMode: "full_file" | "partial_preview" | "unknown";
  readAt: string;
};

export type ReadFieldContext = {
  startLine: number;
  numLines: number;
  totalLines: number;
  // Strict "is this a full-file read?" interpretation: when the Read result
  // carries an explicit read_mode/is_full_file flag, trust it; otherwise infer
  // from startLine/numLines/totalLines. Callers that want a looser check (e.g.
  // WriteTool) can OR in their own heuristic via the `accept` predicate.
  isFullFile: boolean;
};

/**
 * Find the most recent Read tool_result for `filePath` in the transcript,
 * scanning backwards. Returns the first match that passes `accept` (or the
 * first match if `accept` is omitted) as a full ReadSnapshot. Returns null if
 * none. `accept` lets each caller plug in its own "is this a full read?"
 * predicate without duplicating the scan/parse loop.
 */
export function findLatestReadSnapshot(
  messages: TranscriptMessageSnapshot[] | undefined,
  filePath: string,
  accept?: (fileRecord: ReadFilePayload, fields: ReadFieldContext) => boolean
): ReadSnapshot | null {
  if (!messages) {
    return null;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.kind !== "tool_result" ||
      getTranscriptToolName(message) !== "Read"
    ) {
      continue;
    }

    const llmContent = getTranscriptMessageMetadata(message)?.llmContent;
    const readFile =
      llmContent && typeof llmContent === "object"
        ? (llmContent as Record<string, unknown>).file
        : null;
    if (!readFile || typeof readFile !== "object") {
      continue;
    }

    const fileRecord = readFile as ReadFilePayload;
    if (fileRecord.file_path !== filePath) {
      continue;
    }

    const startLine =
      typeof fileRecord.start_line === "number" ? fileRecord.start_line : Number(fileRecord.start_line);
    const numLines =
      typeof fileRecord.num_lines === "number" ? fileRecord.num_lines : Number(fileRecord.num_lines);
    const totalLines =
      typeof fileRecord.total_lines === "number" ? fileRecord.total_lines : Number(fileRecord.total_lines);
    const hasExplicitReadMode =
      typeof fileRecord.read_mode === "string" || typeof fileRecord.is_full_file === "boolean";
    const isFullFile = hasExplicitReadMode
      ? fileRecord.is_full_file === true || fileRecord.read_mode === "full_file"
      : startLine === 0 &&
        Number.isFinite(numLines) &&
        Number.isFinite(totalLines) &&
        numLines === totalLines;

    if (accept && !accept(fileRecord, { startLine, numLines, totalLines, isFullFile })) {
      continue;
    }

    return {
      content: typeof fileRecord.content === "string" ? fileRecord.content : "",
      contentSha:
        typeof fileRecord.content_sha === "string" ? fileRecord.content_sha : undefined,
      numLines: Number.isFinite(numLines) ? numLines : 0,
      startLine: Number.isFinite(startLine) ? startLine : 0,
      totalLines: Number.isFinite(totalLines) ? totalLines : 0,
      readMode:
        fileRecord.read_mode === "full_file" || fileRecord.read_mode === "partial_preview"
          ? fileRecord.read_mode
          : isFullFile
            ? "full_file"
            : "unknown",
      readAt: message.createdAt
    };
  }

  return null;
}
