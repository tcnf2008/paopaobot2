import test from "node:test";
import assert from "node:assert/strict";
import type { TranscriptMessageSnapshot } from "@paopao/shared";
import { getDisplayedTurnMessage } from "./chatTurnPresentation";
import { formatDuration } from "./ChatPanel";
import { toPendingAttachmentFromAsset } from "./Composer";

function createMessage(
  overrides: Partial<TranscriptMessageSnapshot>
): TranscriptMessageSnapshot {
  return {
    id: overrides.id ?? "msg_test",
    sessionId: overrides.sessionId ?? "session_test",
    sequenceNo: overrides.sequenceNo ?? 1,
    role: overrides.role ?? "assistant",
    kind: overrides.kind ?? "text",
    parentMessageId: overrides.parentMessageId ?? null,
    logicalParentMessageId: overrides.logicalParentMessageId ?? null,
    isSidechain: overrides.isSidechain ?? false,
    agentId: overrides.agentId ?? null,
    taskId: overrides.taskId ?? null,
    promptId: overrides.promptId ?? null,
    contentText: overrides.contentText ?? "",
    contentJson: overrides.contentJson ?? null,
    attachments: overrides.attachments ?? null,
    createdAt: overrides.createdAt ?? "2026-04-13T09:00:00.000Z"
  };
}

test("getDisplayedTurnMessage reuses attachments from an earlier assistant message in the same turn", () => {
  const attachment = {
    assetId: "asset_md",
    workspaceId: "ws_test",
    sessionId: "session_test",
    name: "output.md",
    originalName: "output.md",
    attachmentType: "local_file" as const,
    attachmentUri: "/tmp/output.md",
    mimeType: "text/markdown",
    extension: "md",
    sizeBytes: 42,
    sha256: "abc",
    source: "agent_generated" as const,
    previewKind: "markdown" as const,
    storagePath: "/tmp/output.md",
    textPreview: "# output",
    createdAt: "2026-04-13T09:00:01.000Z"
  };

  const userMessage = createMessage({
    id: "msg_user",
    role: "user",
    kind: "text",
    contentText: "convert this file"
  });
  const attachmentMessage = createMessage({
    id: "msg_attachment",
    sequenceNo: 14,
    contentText: "已将文件附上",
    attachments: [attachment]
  });
  const finalMessage = createMessage({
    id: "msg_final",
    sequenceNo: 15,
    contentText: "转换完成。",
    attachments: null
  });

  const displayed = getDisplayedTurnMessage({
    userMessage,
    processMessages: [attachmentMessage],
    finalMessage
  });

  assert.equal(displayed.id, "msg_final");
  assert.equal(displayed.contentText, "转换完成。");
  assert.deepEqual(displayed.attachments, [attachment]);
});

test("getDisplayedTurnMessage keeps the final message attachments when they already exist", () => {
  const finalMessage = createMessage({
    id: "msg_final_with_attachment",
    attachments: [
      {
        assetId: "asset_md",
        workspaceId: "ws_test",
        sessionId: "session_test",
        name: "output.md",
        originalName: "output.md",
        attachmentType: "local_file",
        attachmentUri: "/tmp/output.md",
        mimeType: "text/markdown",
        extension: "md",
        sizeBytes: 42,
        sha256: "abc",
        source: "agent_generated",
        previewKind: "markdown",
        storagePath: "/tmp/output.md",
        textPreview: "# output",
        createdAt: "2026-04-13T09:00:01.000Z"
      }
    ]
  });

  const displayed = getDisplayedTurnMessage({
    userMessage: createMessage({ id: "msg_user", role: "user", kind: "text" }),
    processMessages: [],
    finalMessage
  });

  assert.equal(displayed, finalMessage);
});

test("formatDuration formats seconds and minutes correctly with zero-clamp defense", () => {
  const start = "2026-04-13T09:00:00.000Z";

  // 1. 同一时间或时间倒流防御
  assert.equal(formatDuration(start, start), "0s");
  assert.equal(formatDuration(start, "2026-04-13T08:59:50.000Z"), "0s");

  // 2. 秒级展示
  assert.equal(formatDuration(start, "2026-04-13T09:00:15.000Z"), "15s");
  assert.equal(formatDuration(start, "2026-04-13T09:00:59.000Z"), "59s");

  // 3. 整分钟展示
  assert.equal(formatDuration(start, "2026-04-13T09:02:00.000Z"), "2m");

  // 4. 分钟 + 秒展示
  assert.equal(formatDuration(start, "2026-04-13T09:03:25.000Z"), "3m 25s");

  // 5. 异常日期防御
  assert.equal(formatDuration("invalid", "invalid"), "0s");
  assert.equal(formatDuration("", "2026-04-13T09:00:00.000Z"), "0s");

  // 6. 临界进位测试 (59.6s -> 1m)
  assert.equal(formatDuration(start, "2026-04-13T09:00:59.600Z"), "1m");
});

test("toPendingAttachmentFromAsset converts image attachment preserving previewUrl, originalName and local_file upload", () => {
  const imageAttachment = {
    assetId: "asset_img_123",
    workspaceId: "ws_test",
    sessionId: "session_test",
    name: "diagram.png",
    originalName: "user_diagram.png",
    attachmentType: "local_file" as const,
    attachmentUri: "/path/to/diagram.png",
    mimeType: "image/png",
    extension: "png",
    sizeBytes: 10240,
    sha256: "hash123",
    source: "user_upload" as const,
    previewKind: "image" as const,
    storagePath: "/storage/session_test/asset_img_123-diagram.png",
    textPreview: null,
    createdAt: "2026-04-13T09:00:00.000Z"
  };

  const converted = toPendingAttachmentFromAsset(imageAttachment);

  assert.equal(converted.name, "user_diagram.png");
  assert.equal(converted.mimeType, "image/png");
  assert.equal(converted.sizeBytes, 10240);
  assert.equal(converted.sourceLabel, "图片");
  assert.equal(
    converted.previewUrl,
    `paopao-attachment://attachment?path=${encodeURIComponent("/storage/session_test/asset_img_123-diagram.png")}`
  );
  assert.equal(converted.upload.kind, "local_file");
  if (converted.upload.kind === "local_file") {
    assert.equal(converted.upload.localPath, "/storage/session_test/asset_img_123-diagram.png");
    assert.equal(converted.upload.originalName, "user_diagram.png");
    assert.equal(converted.upload.mimeType, "image/png");
  }
});

test("toPendingAttachmentFromAsset converts non-image attachment without previewUrl", () => {
  const docAttachment = {
    assetId: "asset_doc_456",
    workspaceId: "ws_test",
    sessionId: "session_test",
    name: "report.pdf",
    originalName: "quarterly_report.pdf",
    attachmentType: "local_file" as const,
    attachmentUri: "/path/to/report.pdf",
    mimeType: "application/pdf",
    extension: "pdf",
    sizeBytes: 51200,
    sha256: "hash456",
    source: "user_upload" as const,
    previewKind: "pdf" as const,
    storagePath: "/storage/session_test/asset_doc_456-report.pdf",
    textPreview: null,
    createdAt: "2026-04-13T09:00:00.000Z"
  };

  const converted = toPendingAttachmentFromAsset(docAttachment);

  assert.equal(converted.name, "quarterly_report.pdf");
  assert.equal(converted.mimeType, "application/pdf");
  assert.equal(converted.sourceLabel, "附件");
  assert.equal(converted.previewUrl, undefined);
  assert.equal(converted.upload.kind, "local_file");
  if (converted.upload.kind === "local_file") {
    assert.equal(converted.upload.localPath, "/storage/session_test/asset_doc_456-report.pdf");
    assert.equal(converted.upload.originalName, "quarterly_report.pdf");
    assert.equal(converted.upload.mimeType, "application/pdf");
  }
});
