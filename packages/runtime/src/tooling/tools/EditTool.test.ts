import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EditTool } from "./EditTool.ts";
import { ReadTool } from "./ReadTool.ts";
import type { TranscriptMessageSnapshot } from "@paopao/shared";
import type { ToolExecutionContext } from "../types.ts";

const mockAppSettings = {
  accessPermission: "full_disk_access" as const,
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

function createMockTranscriptMessage(input: {
  id: string;
  toolCallId: string;
  toolName: string;
  rawOutputText: string;
  llmContent: Record<string, unknown>;
}): TranscriptMessageSnapshot {
  return {
    id: input.id,
    sessionId: "s_1",
    sequenceNo: 1,
    role: "user",
    kind: "tool_result",
    createdAt: new Date().toISOString(),
    contentText: input.rawOutputText,
    content: [
      {
        type: "tool_result",
        tool_use_id: input.toolCallId,
        tool_name: input.toolName,
        content: input.rawOutputText
      }
    ],
    metadata: {
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      llmContent: input.llmContent
    }
  };
}

function createMockContext(
  workspaceRoot: string,
  transcriptMessages: TranscriptMessageSnapshot[] = []
): ToolExecutionContext {
  return {
    workspaceRoot,
    allowedRoots: [workspaceRoot],
    accessPermission: "full_disk_access",
    appSettings: mockAppSettings,
    transcriptMessages
  };
}

test("EditTool tests", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edit-tool-test-"));

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test("allows edit after partial read on large file without deadlock", async () => {
    const filePath = path.join(tmpDir, "large_file.ts");
    const lines: string[] = [];
    for (let i = 1; i <= 300; i += 1) {
      lines.push(`const var_${i} = ${i};`);
    }
    fs.writeFileSync(filePath, lines.join("\n"), "utf8");

    // 模拟 Partial Read：仅读取第 10 到 15 行
    const readInput = ReadTool.normalizeInput(
      { file_path: filePath, offset: 10, limit: 5 },
      { workspaceRoot: tmpDir, accessPermission: "full_disk_access" }
    );
    const readOutput = await ReadTool.execute(readInput, createMockContext(tmpDir));

    const transcriptMessages: TranscriptMessageSnapshot[] = [
      createMockTranscriptMessage({
        id: "msg_1",
        toolCallId: "call_read_1",
        toolName: "Read",
        rawOutputText: readOutput.rawOutputText,
        llmContent: readOutput.llmContent
      })
    ];

    const context = createMockContext(tmpDir, transcriptMessages);
    const editInput = EditTool.normalizeInput(
      {
        file_path: filePath,
        old_string: "const var_12 = 12;",
        new_string: "const var_12 = 999;"
      },
      context
    );

    const editOutput = await EditTool.execute(editInput, context);
    assert.ok(editOutput.rawOutputText.includes("-const var_12 = 12;"));
    assert.ok(editOutput.rawOutputText.includes("+const var_12 = 999;"));

    const updatedContent = fs.readFileSync(filePath, "utf8");
    assert.ok(updatedContent.includes("const var_12 = 999;"));
    assert.ok(!updatedContent.includes("const var_12 = 12;"));
  });

  await t.test("supports quote normalization (curly quotes vs straight quotes)", async () => {
    const filePath = path.join(tmpDir, "quotes_file.ts");
    // 原文件中包含弯引号
    fs.writeFileSync(filePath, `const greeting = “Hello World”;`, "utf8");

    // 伪造 Read 记录
    const readInput = ReadTool.normalizeInput(
      { file_path: filePath, read_all: true },
      { workspaceRoot: tmpDir, accessPermission: "full_disk_access" }
    );
    const readOutput = await ReadTool.execute(readInput, createMockContext(tmpDir));
    const transcriptMessages: TranscriptMessageSnapshot[] = [
      createMockTranscriptMessage({
        id: "msg_quotes",
        toolCallId: "c1",
        toolName: "Read",
        rawOutputText: readOutput.rawOutputText,
        llmContent: readOutput.llmContent
      })
    ];
    const context = createMockContext(tmpDir, transcriptMessages);

    // 模型使用普通直引号传入 old_string
    const editInput = EditTool.normalizeInput(
      {
        file_path: filePath,
        old_string: 'const greeting = "Hello World";',
        new_string: 'const greeting = "Hello PaoPao";'
      },
      context
    );

    const editOutput = await EditTool.execute(editInput, context);
    assert.ok(editOutput.rawOutputText.includes("Hello PaoPao"));
    const updatedContent = fs.readFileSync(filePath, "utf8");
    assert.ok(updatedContent.includes("Hello PaoPao"));
  });

  await t.test("supports trailing whitespace and CRLF tolerance", async () => {
    const filePath = path.join(tmpDir, "crlf_spaces.ts");
    // 原文件每行带 CRLF 且行末有空格
    fs.writeFileSync(filePath, "function test() {   \r\n  return true;   \r\n}", "utf8");

    const readInput = ReadTool.normalizeInput(
      { file_path: filePath, read_all: true },
      { workspaceRoot: tmpDir, accessPermission: "full_disk_access" }
    );
    const readOutput = await ReadTool.execute(readInput, createMockContext(tmpDir));
    const transcriptMessages: TranscriptMessageSnapshot[] = [
      createMockTranscriptMessage({
        id: "msg_crlf",
        toolCallId: "c2",
        toolName: "Read",
        rawOutputText: readOutput.rawOutputText,
        llmContent: readOutput.llmContent
      })
    ];
    const context = createMockContext(tmpDir, transcriptMessages);

    // 模型使用标准 LF 且行尾无多余空格传入
    const editInput = EditTool.normalizeInput(
      {
        file_path: filePath,
        old_string: "function test() {\n  return true;\n}",
        new_string: "function test() {\n  return false;\n}"
      },
      context
    );

    await EditTool.execute(editInput, context);
    const updatedContent = fs.readFileSync(filePath, "utf8");
    assert.ok(updatedContent.includes("return false;"));
  });

  await t.test("accurately matches old_string with trailing newline without swallowing subsequent lines", async () => {
    const filePath = path.join(tmpDir, "trailing_newline.ts");
    // 源文件有两段代码，中间由空行隔开
    fs.writeFileSync(filePath, "const a = 1;\n\nconst b = 2;\n", "utf8");

    const readInput = ReadTool.normalizeInput(
      { file_path: filePath, read_all: true },
      { workspaceRoot: tmpDir, accessPermission: "full_disk_access" }
    );
    const readOutput = await ReadTool.execute(readInput, createMockContext(tmpDir));
    const transcriptMessages: TranscriptMessageSnapshot[] = [
      createMockTranscriptMessage({
        id: "msg_newline",
        toolCallId: "c_nl",
        toolName: "Read",
        rawOutputText: readOutput.rawOutputText,
        llmContent: readOutput.llmContent
      })
    ];
    const context = createMockContext(tmpDir, transcriptMessages);

    // 模型传入带 CRLF 换行符的 old_string: "const a = 1;\r\n"
    const editInput = EditTool.normalizeInput(
      {
        file_path: filePath,
        old_string: "const a = 1;\r\n",
        new_string: "const a = 100;\n"
      },
      context
    );

    await EditTool.execute(editInput, context);
    const updatedContent = fs.readFileSync(filePath, "utf8");
    // 验证第一行被替换，并且中间的空行没有被意外吞掉
    assert.equal(updatedContent, "const a = 100;\n\nconst b = 2;\n");
  });

  await t.test("throws file_not_read if file was never read in session", async () => {
    const filePath = path.join(tmpDir, "unread.ts");
    fs.writeFileSync(filePath, "const unread = 1;", "utf8");
    const context = createMockContext(tmpDir, []);

    const editInput = EditTool.normalizeInput(
      {
        file_path: filePath,
        old_string: "const unread = 1;",
        new_string: "const unread = 2;"
      },
      context
    );

    await assert.rejects(
      async () => {
        await EditTool.execute(editInput, context);
      },
      (err: any) => {
        assert.equal(err.code, "file_not_read");
        assert.doesNotMatch(err.message, /fully read/);
        return true;
      }
    );
  });

  await t.test("allows edit after partial read on small file (<= 200 lines)", async () => {
    const filePath = path.join(tmpDir, "small_file.ts");
    fs.writeFileSync(filePath, "const a = 1;\nconst b = 2;\nconst c = 3;", "utf8");

    const readInput = ReadTool.normalizeInput(
      { file_path: filePath, offset: 1, limit: 1 },
      { workspaceRoot: tmpDir, accessPermission: "full_disk_access" }
    );
    const readOutput = await ReadTool.execute(readInput, createMockContext(tmpDir));

    const transcriptMessages: TranscriptMessageSnapshot[] = [
      createMockTranscriptMessage({
        id: "msg_small_partial",
        toolCallId: "c_small_partial",
        toolName: "Read",
        rawOutputText: readOutput.rawOutputText,
        llmContent: readOutput.llmContent
      })
    ];

    const context = createMockContext(tmpDir, transcriptMessages);
    const editInput = EditTool.normalizeInput(
      {
        file_path: filePath,
        old_string: "const b = 2;",
        new_string: "const b = 20;"
      },
      context
    );

    await EditTool.execute(editInput, context);
    assert.equal(fs.readFileSync(filePath, "utf8"), "const a = 1;\nconst b = 20;\nconst c = 3;");
  });

  await t.test("allows edit even when latest partial read inspected a different section", async () => {
    const filePath = path.join(tmpDir, "multi_read.ts");
    const lines = Array.from({ length: 250 }, (_, index) => `const line_${index} = ${index};`);
    fs.writeFileSync(filePath, lines.join("\n"), "utf8");

    const firstRead = await ReadTool.execute(
      ReadTool.normalizeInput(
        { file_path: filePath, offset: 150, limit: 20 },
        { workspaceRoot: tmpDir, accessPermission: "full_disk_access" }
      ),
      createMockContext(tmpDir)
    );
    const secondRead = await ReadTool.execute(
      ReadTool.normalizeInput(
        { file_path: filePath, offset: 0, limit: 10 },
        { workspaceRoot: tmpDir, accessPermission: "full_disk_access" }
      ),
      createMockContext(tmpDir)
    );

    const transcriptMessages: TranscriptMessageSnapshot[] = [
      createMockTranscriptMessage({
        id: "msg_r1",
        toolCallId: "c_r1",
        toolName: "Read",
        rawOutputText: firstRead.rawOutputText,
        llmContent: firstRead.llmContent
      }),
      createMockTranscriptMessage({
        id: "msg_r2",
        toolCallId: "c_r2",
        toolName: "Read",
        rawOutputText: secondRead.rawOutputText,
        llmContent: secondRead.llmContent
      })
    ];

    const context = createMockContext(tmpDir, transcriptMessages);
    const editInput = EditTool.normalizeInput(
      {
        file_path: filePath,
        old_string: "const line_155 = 155;",
        new_string: "const line_155 = 999;"
      },
      context
    );

    await EditTool.execute(editInput, context);
    assert.ok(fs.readFileSync(filePath, "utf8").includes("const line_155 = 999;"));
  });

  await t.test("throws file_modified_since_read when file changed after partial read", async () => {
    const filePath = path.join(tmpDir, "stale_file.ts");
    fs.writeFileSync(filePath, "const x = 1;\nconst y = 2;", "utf8");

    const readOutput = await ReadTool.execute(
      ReadTool.normalizeInput(
        { file_path: filePath, offset: 0, limit: 1 },
        { workspaceRoot: tmpDir, accessPermission: "full_disk_access" }
      ),
      createMockContext(tmpDir)
    );

    fs.writeFileSync(filePath, "const x = 1;\nconst y = 3;", "utf8");

    const context = createMockContext(tmpDir, [
      createMockTranscriptMessage({
        id: "msg_stale",
        toolCallId: "c_stale",
        toolName: "Read",
        rawOutputText: readOutput.rawOutputText,
        llmContent: readOutput.llmContent
      })
    ]);

    const editInput = EditTool.normalizeInput(
      {
        file_path: filePath,
        old_string: "const x = 1;",
        new_string: "const x = 10;"
      },
      context
    );

    await assert.rejects(
      async () => {
        await EditTool.execute(editInput, context);
      },
      (err: any) => {
        assert.equal(err.code, "file_modified_since_read");
        return true;
      }
    );
  });
});
