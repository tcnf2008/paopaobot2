import path from "node:path";
import type {
  TranscriptDisplayDiffHunk,
  TranscriptDisplayDiffLine,
  TranscriptFileChangeDisplay
} from "@paopao/shared";

const CONTEXT_LINES = 3;
const MAX_MIDDLE_PRODUCT = 24_000;
const MAX_RENDER_HUNKS = 8;
const MAX_RENDER_LINES = 220;
const MAX_LINES_PER_HUNK = 80;

type DiffOperation =
  | { type: "equal"; text: string }
  | { type: "remove"; text: string }
  | { type: "add"; text: string };

type NumberedDiffLine = TranscriptDisplayDiffLine & {
  operationIndex: number;
};

function splitIntoLines(value: string): string[] {
  if (!value) {
    return [];
  }

  const normalized = value.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

function buildLineDiff(oldLines: string[], newLines: string[]): DiffOperation[] {
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let oldSuffix = oldLines.length - 1;
  let newSuffix = newLines.length - 1;
  while (
    oldSuffix >= prefix &&
    newSuffix >= prefix &&
    oldLines[oldSuffix] === newLines[newSuffix]
  ) {
    oldSuffix -= 1;
    newSuffix -= 1;
  }

  const operations: DiffOperation[] = [];
  for (const line of oldLines.slice(0, prefix)) {
    operations.push({ type: "equal", text: line });
  }

  const oldMiddle = oldLines.slice(prefix, oldSuffix + 1);
  const newMiddle = newLines.slice(prefix, newSuffix + 1);
  operations.push(...buildMiddleOperations(oldMiddle, newMiddle));

  for (const line of oldLines.slice(oldSuffix + 1)) {
    operations.push({ type: "equal", text: line });
  }

  return operations;
}

function buildMiddleOperations(oldMiddle: string[], newMiddle: string[]): DiffOperation[] {
  if (oldMiddle.length === 0) {
    return newMiddle.map((text) => ({ type: "add" as const, text }));
  }

  if (newMiddle.length === 0) {
    return oldMiddle.map((text) => ({ type: "remove" as const, text }));
  }

  if (oldMiddle.length * newMiddle.length > MAX_MIDDLE_PRODUCT) {
    return [
      ...oldMiddle.map((text) => ({ type: "remove" as const, text })),
      ...newMiddle.map((text) => ({ type: "add" as const, text }))
    ];
  }

  const dp: number[][] = Array.from({ length: oldMiddle.length + 1 }, () =>
    new Array<number>(newMiddle.length + 1).fill(0)
  );

  for (let oldIndex = oldMiddle.length - 1; oldIndex >= 0; oldIndex -= 1) {
    for (let newIndex = newMiddle.length - 1; newIndex >= 0; newIndex -= 1) {
      dp[oldIndex][newIndex] =
        oldMiddle[oldIndex] === newMiddle[newIndex]
          ? dp[oldIndex + 1][newIndex + 1] + 1
          : Math.max(dp[oldIndex + 1][newIndex], dp[oldIndex][newIndex + 1]);
    }
  }

  const operations: DiffOperation[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  while (oldIndex < oldMiddle.length && newIndex < newMiddle.length) {
    if (oldMiddle[oldIndex] === newMiddle[newIndex]) {
      operations.push({ type: "equal", text: oldMiddle[oldIndex] });
      oldIndex += 1;
      newIndex += 1;
      continue;
    }

    if (dp[oldIndex + 1][newIndex] >= dp[oldIndex][newIndex + 1]) {
      operations.push({ type: "remove", text: oldMiddle[oldIndex] });
      oldIndex += 1;
      continue;
    }

    operations.push({ type: "add", text: newMiddle[newIndex] });
    newIndex += 1;
  }

  while (oldIndex < oldMiddle.length) {
    operations.push({ type: "remove", text: oldMiddle[oldIndex] });
    oldIndex += 1;
  }

  while (newIndex < newMiddle.length) {
    operations.push({ type: "add", text: newMiddle[newIndex] });
    newIndex += 1;
  }

  return operations;
}

function numberOperations(operations: DiffOperation[]): NumberedDiffLine[] {
  const numbered: NumberedDiffLine[] = [];
  let oldLineNumber = 1;
  let newLineNumber = 1;

  operations.forEach((operation, operationIndex) => {
    const line: NumberedDiffLine = {
      type:
        operation.type === "equal"
          ? "context"
          : operation.type,
      text: operation.text,
      oldLineNumber: operation.type === "add" ? null : oldLineNumber,
      newLineNumber: operation.type === "remove" ? null : newLineNumber,
      operationIndex
    };
    numbered.push(line);

    if (operation.type !== "add") {
      oldLineNumber += 1;
    }
    if (operation.type !== "remove") {
      newLineNumber += 1;
    }
  });

  return numbered;
}

function findPreviousLineNumber(
  lines: NumberedDiffLine[],
  startIndex: number,
  key: "oldLineNumber" | "newLineNumber"
): number | null {
  for (let index = startIndex; index >= 0; index -= 1) {
    const value = lines[index]?.[key];
    if (value !== null && value !== undefined) {
      return value;
    }
  }

  return null;
}

function buildHunks(numberedLines: NumberedDiffLine[]): {
  hunks: TranscriptDisplayDiffHunk[];
  additions: number;
  deletions: number;
  truncated: boolean;
} {
  const changeIndices = numberedLines
    .map((line, index) => (line.type === "context" ? -1 : index))
    .filter((index) => index >= 0);
  const additions = numberedLines.filter((line) => line.type === "add").length;
  const deletions = numberedLines.filter((line) => line.type === "remove").length;

  if (changeIndices.length === 0) {
    return {
      hunks: [],
      additions,
      deletions,
      truncated: false
    };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  let currentStart = Math.max(0, changeIndices[0] - CONTEXT_LINES);
  let currentEnd = Math.min(numberedLines.length - 1, changeIndices[0] + CONTEXT_LINES);

  for (let index = 1; index < changeIndices.length; index += 1) {
    const changeIndex = changeIndices[index];
    const nextStart = Math.max(0, changeIndex - CONTEXT_LINES);
    const nextEnd = Math.min(numberedLines.length - 1, changeIndex + CONTEXT_LINES);

    if (nextStart <= currentEnd + 1) {
      currentEnd = Math.max(currentEnd, nextEnd);
      continue;
    }

    ranges.push({ start: currentStart, end: currentEnd });
    currentStart = nextStart;
    currentEnd = nextEnd;
  }

  ranges.push({ start: currentStart, end: currentEnd });

  const hunks: TranscriptDisplayDiffHunk[] = [];
  let truncated = false;
  let remainingLines = MAX_RENDER_LINES;

  for (const range of ranges) {
    if (hunks.length >= MAX_RENDER_HUNKS || remainingLines <= 0) {
      truncated = true;
      break;
    }

    const slice = numberedLines.slice(range.start, range.end + 1);
    const oldStart =
      slice.find((line) => line.oldLineNumber !== null)?.oldLineNumber ??
      (findPreviousLineNumber(numberedLines, range.start - 1, "oldLineNumber") ?? 0) + 1;
    const newStart =
      slice.find((line) => line.newLineNumber !== null)?.newLineNumber ??
      (findPreviousLineNumber(numberedLines, range.start - 1, "newLineNumber") ?? 0) + 1;
    const oldLines = slice.filter((line) => line.type !== "add").length;
    const newLines = slice.filter((line) => line.type !== "remove").length;

    let hunkLines = slice;
    let hunkTruncated = false;
    const allowedForHunk = Math.min(MAX_LINES_PER_HUNK, remainingLines);
    if (hunkLines.length > allowedForHunk) {
      hunkLines = hunkLines.slice(0, allowedForHunk);
      hunkTruncated = true;
      truncated = true;
    }

    hunks.push({
      oldStart,
      oldLines,
      newStart,
      newLines,
      header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`,
      lines: hunkLines.map((line) => ({
        type: line.type,
        text: line.text,
        oldLineNumber: line.oldLineNumber,
        newLineNumber: line.newLineNumber
      })),
      truncated: hunkTruncated
    });

    remainingLines -= hunkLines.length;
  }

  return {
    hunks,
    additions,
    deletions,
    truncated
  };
}

function buildDisplayPath(workspaceRoot: string, filePath: string): string {
  const relative = path.relative(workspaceRoot, filePath);
  const displayPath =
    relative && !relative.startsWith("..") ? relative : path.basename(filePath);
  return displayPath.replace(/\\/g, "/");
}

export function formatFileChangeSummary(change: TranscriptFileChangeDisplay): string {
  const verb = change.action === "created" ? "Created" : "Edited";
  return `${verb} ${change.displayPath} +${change.additions} -${change.deletions}`;
}

export function buildUnifiedDiffText(change: TranscriptFileChangeDisplay): string {
  const lines = [
    `--- a/${change.displayPath}`,
    `+++ b/${change.displayPath}`
  ];

  for (const hunk of change.hunks) {
    lines.push(hunk.header);
    for (const line of hunk.lines) {
      const prefix = line.type === "add" ? "+" : line.type === "remove" ? "-" : " ";
      lines.push(`${prefix}${line.text}`);
    }
    if (hunk.truncated) {
      lines.push("... diff truncated ...");
    }
  }

  if (change.truncated && change.hunks.length === 0) {
    lines.push("... diff truncated ...");
  }

  return lines.join("\n");
}

export function buildFileChangeDisplay(input: {
  workspaceRoot: string;
  filePath: string;
  oldContent: string;
  newContent: string;
  action: "created" | "edited";
}): TranscriptFileChangeDisplay {
  const operations = buildLineDiff(splitIntoLines(input.oldContent), splitIntoLines(input.newContent));
  const { hunks, additions, deletions, truncated } = buildHunks(numberOperations(operations));

  return {
    kind: "file_change",
    action: input.action,
    path: input.filePath,
    displayPath: buildDisplayPath(input.workspaceRoot, input.filePath),
    additions,
    deletions,
    hunks,
    truncated
  };
}
