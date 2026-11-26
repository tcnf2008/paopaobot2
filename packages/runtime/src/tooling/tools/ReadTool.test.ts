import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ReadTool } from "./ReadTool.ts";

const mockAppSettings = {
  accessPermission: "workspace_only" as const,
  models: [],
  defaultModelId: null,
  lastUsedModelId: null,
  lastUsedThinkingEffort: null,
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

  await t.test("reads a small file without truncation and formats with line numbers", async () => {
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

    assert.match(output.rawOutputText, /^\s*1 \| Hello, world!/m);
    assert.match(output.rawOutputText, /^\s*2 \| Line 2/m);
    assert.match(output.rawOutputText, /^\s*3 \| Line 3/m);
    const fileMeta = output.llmContent.file as any;
    assert.equal(fileMeta.is_truncated, false);
    assert.equal(fileMeta.is_full_file, true);
    assert.equal(fileMeta.read_mode, "full_file");
    assert.equal(fileMeta.content, output.rawOutputText);
  });

  await t.test("formats line numbers starting from offset + 1 when paged", async () => {
    const input = ReadTool.normalizeInput({
      file_path: smallFilePath,
      offset: 1,
      limit: 2
    }, {
      workspaceRoot,
      accessPermission: "workspace_only"
    });

    const output = await ReadTool.execute(input, {
      workspaceRoot,
      accessPermission: "workspace_only",
      appSettings: mockAppSettings
    });

    assert.match(output.rawOutputText, /^\s*2 \| Line 2/m);
    assert.match(output.rawOutputText, /^\s*3 \| Line 3/m);
    assert.doesNotMatch(output.rawOutputText, /^\s*1 \| Hello/m);
  });

  await t.test("intercepts binary file and throws binary_file_not_supported", async () => {
    const binFilePath = path.join(workspaceRoot, "temp_binary_test_file.wasm");
    fs.writeFileSync(binFilePath, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01]));
    try {
      const input = ReadTool.normalizeInput({
        file_path: binFilePath,
        read_all: true
      }, {
        workspaceRoot,
        accessPermission: "workspace_only"
      });

      await assert.rejects(
        async () => {
          await ReadTool.execute(input, {
            workspaceRoot,
            accessPermission: "workspace_only",
            appSettings: mockAppSettings
          });
        },
        (err: any) => {
          assert.equal(err.code, "binary_file_not_supported");
          return true;
        }
      );
    } finally {
      if (fs.existsSync(binFilePath)) {
        fs.unlinkSync(binFilePath);
      }
    }
  });

  await t.test("safely handles image files without dumping raw binary text", async () => {
    const imgFilePath = path.join(workspaceRoot, "temp_test_image.png");
    fs.writeFileSync(imgFilePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    try {
      const input = ReadTool.normalizeInput({
        file_path: imgFilePath,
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

      assert.match(output.rawOutputText, /\[Image file: .*temp_test_image\.png/);
      assert.equal(output.mimeType, "image/png");
      assert.equal(output.llmContent.type, "image_info");
    } finally {
      if (fs.existsSync(imgFilePath)) {
        fs.unlinkSync(imgFilePath);
      }
    }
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
    assert.match(output.rawOutputText, /^\s*1 \| a+/);
    assert.ok(output.rawOutputText.length >= 50_000);
    assert.match(output.rawOutputText, /WARNING: Content truncated/);
    assert.match(output.rawOutputText, /Grep/);
    assert.match(output.rawOutputText, /shell\/bash/);

    // meta 内容也应该同步为 rawOutputText
    assert.equal(fileMeta.content, output.rawOutputText);
  });
});
