import test from "node:test";
import assert from "node:assert/strict";
import { buildFileChangeDisplay, formatFileChangeSummary } from "./fileChangeDisplay.ts";

test("buildFileChangeDisplay captures edited line hunks", () => {
  const change = buildFileChangeDisplay({
    workspaceRoot: "/workspace",
    filePath: "/workspace/src/example.ts",
    oldContent: ["const a = 1;", "const b = 2;", "return a + b;"].join("\n"),
    newContent: ["const a = 1;", "const b = 3;", "return a + b;"].join("\n"),
    action: "edited"
  });

  assert.equal(change.kind, "file_change");
  assert.equal(change.action, "edited");
  assert.equal(change.displayPath, "src/example.ts");
  assert.equal(change.additions, 1);
  assert.equal(change.deletions, 1);
  assert.equal(change.hunks.length, 1);
  assert.equal(
    change.hunks[0]?.lines.some((line) => line.type === "remove" && line.text.includes("const b = 2;")),
    true
  );
  assert.equal(
    change.hunks[0]?.lines.some((line) => line.type === "add" && line.text.includes("const b = 3;")),
    true
  );
  assert.equal(formatFileChangeSummary(change), "Edited src/example.ts +1 -1");
});

test("buildFileChangeDisplay captures created files as additions", () => {
  const change = buildFileChangeDisplay({
    workspaceRoot: "/workspace",
    filePath: "/workspace/new-file.ts",
    oldContent: "",
    newContent: ["export const hello = 'world';", "console.log(hello);"].join("\n"),
    action: "created"
  });

  assert.equal(change.action, "created");
  assert.equal(change.additions, 2);
  assert.equal(change.deletions, 0);
  assert.equal(change.hunks.length, 1);
  assert.equal(change.hunks[0]?.lines.every((line) => line.type === "add"), true);
});
