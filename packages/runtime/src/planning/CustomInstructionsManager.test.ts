import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CustomInstructionsManager,
  hasSubstantiveInstructionsContent,
  GLOBAL_AGENTS_FILENAME,
  MAX_CUSTOM_INSTRUCTIONS_CHARS,
  DEFAULT_INSTRUCTIONS_TEMPLATE
} from "./CustomInstructionsManager.ts";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("hasSubstantiveInstructionsContent identifies substantive content correctly", () => {
  assert.equal(hasSubstantiveInstructionsContent(""), false);
  assert.equal(hasSubstantiveInstructionsContent("   \n\n  "), false);
  assert.equal(hasSubstantiveInstructionsContent(DEFAULT_INSTRUCTIONS_TEMPLATE), false);
  assert.equal(hasSubstantiveInstructionsContent("# 规则 1: 必须使用中文"), true);
  assert.equal(hasSubstantiveInstructionsContent("遵守第一性原理"), true);
});

test("CustomInstructionsManager targets fixed AGENTS.md in defaultDir", () => {
  const tempDir = createTempDir("paopao-instructions-");
  const manager = new CustomInstructionsManager({ defaultDir: tempDir });

  assert.equal(manager.getEffectivePath(), path.join(tempDir, GLOBAL_AGENTS_FILENAME));
});

test("CustomInstructionsManager returns null when file is missing or contains only default template", () => {
  const tempDir = createTempDir("paopao-instructions-");
  const manager = new CustomInstructionsManager({ defaultDir: tempDir });
  const fixedPath = manager.getEffectivePath();

  // Missing file -> returns null without creating it
  assert.equal(fs.existsSync(fixedPath), false);
  assert.equal(manager.loadInstructions(), null);
  assert.equal(fs.existsSync(fixedPath), false);

  // Pure default template -> returns null
  fs.writeFileSync(fixedPath, DEFAULT_INSTRUCTIONS_TEMPLATE, "utf8");
  assert.equal(manager.loadInstructions(), null);

  // With actual rules (even with markdown headers) -> returns content
  fs.writeFileSync(fixedPath, "# 规则 1: 必须使用中文\n# 规则 2: 第一性原理", "utf8");
  const loaded = manager.loadInstructions();
  assert.ok(loaded);
  assert.ok(loaded.includes("规则 1: 必须使用中文"));
});

test("CustomInstructionsManager loads content and caches by mtime including empty files", () => {
  const tempDir = createTempDir("paopao-instructions-");
  const manager = new CustomInstructionsManager({ defaultDir: tempDir });
  const fixedPath = manager.getEffectivePath();

  fs.writeFileSync(fixedPath, "Rule 1: Always verify with tests.", "utf8");

  const content1 = manager.loadInstructions();
  assert.equal(content1, "Rule 1: Always verify with tests.");

  // Memory cache hit
  const content2 = manager.loadInstructions();
  assert.equal(content2, "Rule 1: Always verify with tests.");

  // Empty file update
  fs.writeFileSync(fixedPath, "", "utf8");
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(fixedPath, future, future);

  const contentEmpty1 = manager.loadInstructions();
  assert.equal(contentEmpty1, null);

  // Empty file memory cache hit (does not re-read)
  const contentEmpty2 = manager.loadInstructions();
  assert.equal(contentEmpty2, null);
});

test("CustomInstructionsManager truncates content exceeding maxChars", () => {
  const tempDir = createTempDir("paopao-instructions-");
  const manager = new CustomInstructionsManager({
    defaultDir: tempDir,
    maxChars: 100
  });
  const fixedPath = manager.getEffectivePath();
  const longContent = "A".repeat(150);
  fs.writeFileSync(fixedPath, longContent, "utf8");

  const content = manager.loadInstructions();
  assert.ok(content);
  assert.ok(content.startsWith("A".repeat(100)));
  assert.ok(content.includes("[提示：全局自定义指令 (~/.paopao/AGENTS.md) 已超出最大字符限制 (100)，超出部分已截断]"));
});

test("CustomInstructionsManager ensureInstructionsFile explicitly creates template", () => {
  const tempDir = createTempDir("paopao-instructions-");
  const manager = new CustomInstructionsManager({ defaultDir: tempDir });
  const fixedPath = manager.getEffectivePath();

  assert.equal(fs.existsSync(fixedPath), false);
  const createdPath = manager.ensureInstructionsFile();
  assert.equal(createdPath, fixedPath);
  assert.equal(fs.existsSync(fixedPath), true);

  const preview = manager.getPreview();
  assert.equal(preview.exists, true);
  assert.ok(preview.content.includes("全局指令 (Global Instructions)"));
});

test("CustomInstructionsManager preview truncates large files safely", () => {
  const tempDir = createTempDir("paopao-instructions-");
  const manager = new CustomInstructionsManager({ defaultDir: tempDir });
  const fixedPath = manager.getEffectivePath();
  const content = "Line\n".repeat(2000); // ~10,000 chars
  fs.writeFileSync(fixedPath, content, "utf8");

  const preview = manager.getPreview();
  assert.equal(preview.exists, true);
  assert.equal(preview.characterCount, content.length);
  assert.ok(preview.content.length < content.length);
  assert.ok(preview.content.includes("[预览已截断，完整内容请在外部编辑器中查看]"));
});
