import fs from "node:fs";
import path from "node:path";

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

export function ensurePathInsideWorkspace(workspaceRoot: string, targetPath: string): string {
  const resolved = path.resolve(workspaceRoot, targetPath);
  const relative = path.relative(workspaceRoot, resolved);

  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path is outside the workspace: ${targetPath}`);
  }

  return resolved;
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
