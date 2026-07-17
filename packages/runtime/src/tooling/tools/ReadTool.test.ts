import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ReadTool } from "./ReadTool.ts";

const mockAppSettings = {
  accessPermission: "workspace_only" as const,
  llmBaseUrl: "",
  llmApiKey: "",
  llmModel: "",
  llmContextWindowTokens: 128_000,
  llmMaxOutputTokens: 8_192,
  maxToolIterations: 1_000,
  isTaskPanelCollapsed: false
};

test("ReadTool truncation test scenarios", async (t) => {
  const workspaceRoot = process.cwd(); // 用当前工作目录作为 workspaceRoot
  const smallFilePath = path.join(workspaceRoot, "temp_small_test_file.txt");
  const largeFilePath = path.join(workspaceRoot, "temp_large_test_file.txt");

  // 初始化测试文件
  const smallContent = "Hello, world!\nLine 2\nLine 3";
  fs.writeFileSync(smallFilePath, smallContent, "utf8");

  // 生成一个超过 50,000 字符的内容
  const largeContent = "a".repeat(51000);
  fs.writeFileSync(largeFilePath, largeContent, "utf8");

  t.after(() => {
    // 测试完清理临时文件
    if (fs.existsSync(smallFilePath)) {
      fs.unlinkSync(smallFilePath);
    }
    if (fs.existsSync(largeFilePath)) {
      fs.unlinkSync(largeFilePath);
    }
  });

  await t.test("reads a small file without truncation", async () => {
    const input = ReadTool.normalizeInput({
      file_path: smallFilePath,
      read_all: true
    }, {
      workspaceRoot,
      accessPermission: "workspace_only"
    });

    const output = await ReadTool.execute(input, {
      workspaceRoot,
      accessPermission: "workspace_only",
      appSettings: mockAppSettings
    });

    assert.equal(output.rawOutputText, smallContent);
    const fileMeta = output.llmContent.file as any;
    assert.equal(fileMeta.is_truncated, false);
    assert.equal(fileMeta.is_full_file, true);
    assert.equal(fileMeta.read_mode, "full_file");
    assert.equal(fileMeta.content, smallContent);
  });

  await t.test("reads a large file exceeding 50,000 characters and truncates with warning", async () => {
    const input = ReadTool.normalizeInput({
      file_path: largeFilePath,
      read_all: true
    }, {
      workspaceRoot,
      accessPermission: "workspace_only"
    });

    const output = await ReadTool.execute(input, {
      workspaceRoot,
      accessPermission: "workspace_only",
      appSettings: mockAppSettings
    });

    const fileMeta = output.llmContent.file as any;
    assert.equal(fileMeta.is_truncated, true);
    // A full read stays full_file even when the displayed text is capped, so
    // Edit can still satisfy its read-before-write precondition (staleness is
    // verified via content_sha instead of the full content).
    assert.equal(fileMeta.is_full_file, true);
    assert.equal(fileMeta.read_mode, "full_file");
    assert.equal(typeof fileMeta.content_sha, "string");
    assert.notEqual(fileMeta.content_sha, "");

    // 检查截断的长度 (应该是 50,000 字符的内容 + warning 提示)
    const expectedTruncatedPrefix = "a".repeat(50000);
    assert.ok(output.rawOutputText.startsWith(expectedTruncatedPrefix));
    assert.match(output.rawOutputText, /WARNING: Content truncated/);
    assert.match(output.rawOutputText, /Grep/);
    assert.match(output.rawOutputText, /shell\/bash/);

    // meta 内容也应该同步为 rawOutputText
    assert.equal(fileMeta.content, output.rawOutputText);
  });
});
