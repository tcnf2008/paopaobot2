import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WriteTool } from "./WriteTool.ts";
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

test("WriteTool tests", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "write-tool-test-"));

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test("automatically creates deeply nested parent directories without create_directories flag", async () => {
    const deepFilePath = path.join(tmpDir, "sub1", "sub2", "sub3", "new_file.ts");
    assert.equal(fs.existsSync(path.dirname(deepFilePath)), false);

    const context = createMockContext(tmpDir);
    const writeInput = WriteTool.normalizeInput(
      {
        file_path: deepFilePath,
        content: "export const deep = true;"
      },
      context
    );

    const output = await WriteTool.execute(writeInput, context);
    assert.equal(fs.existsSync(deepFilePath), true);
    assert.equal(fs.readFileSync(deepFilePath, "utf8"), "export const deep = true;");
    assert.equal(output.llmContent.created, true);
  });

  await t.test("allows overwriting existing file when it has been read in session", async () => {
    const filePath = path.join(tmpDir, "existing_file.ts");
    fs.writeFileSync(filePath, "const oldContent = 1;", "utf8");

    // 先读一次
    const readInput = ReadTool.normalizeInput(
      { file_path: filePath, read_all: true },
      { workspaceRoot: tmpDir, accessPermission: "full_disk_access" }
    );
    const readOutput = await ReadTool.execute(readInput, createMockContext(tmpDir));

    const transcriptMessages: TranscriptMessageSnapshot[] = [
      createMockTranscriptMessage({
        id: "msg_read",
        toolCallId: "c_read",
        toolName: "Read",
        rawOutputText: readOutput.rawOutputText,
        llmContent: readOutput.llmContent
      })
    ];

    const context = createMockContext(tmpDir, transcriptMessages);
    const writeInput = WriteTool.normalizeInput(
      {
        file_path: filePath,
        content: "const newContent = 2;"
      },
      context
    );

    const validation = await WriteTool.validateInput?.(writeInput, context);
    assert.ok(validation && "result" in validation && validation.result === true);

    const output = await WriteTool.execute(writeInput, context);
    assert.equal(output.llmContent.created, false);
    assert.equal(fs.readFileSync(filePath, "utf8"), "const newContent = 2;");
  });

  await t.test("rejects overwriting existing file if unread in session", async () => {
    const filePath = path.join(tmpDir, "unread_existing.ts");
    fs.writeFileSync(filePath, "const important = true;", "utf8");

    const context = createMockContext(tmpDir, []);
    const writeInput = WriteTool.normalizeInput(
      {
        file_path: filePath,
        content: "const overwrite = false;"
      },
      context
    );

    const validation = await WriteTool.validateInput?.(writeInput, context);
    assert.ok(validation && "result" in validation && validation.result === false);
    assert.ok("code" in validation && validation.code === "write_requires_full_read");
  });
});
