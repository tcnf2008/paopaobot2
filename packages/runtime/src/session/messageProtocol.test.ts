import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { TranscriptMessageSnapshot } from "@paopao/shared";
import { normalizeTranscriptForModel } from "./messageProtocol.ts";

function makeMessage(
  partial: Partial<TranscriptMessageSnapshot> & Pick<TranscriptMessageSnapshot, "role" | "kind" | "contentText">
): TranscriptMessageSnapshot {
  return {
    id: partial.id ?? `msg_${Math.random().toString(36).slice(2, 8)}`,
    sessionId: partial.sessionId ?? "session_1",
    sequenceNo: partial.sequenceNo ?? 1,
    role: partial.role,
    kind: partial.kind,
    contentText: partial.contentText,
    contentJson: partial.contentJson ?? null,
    metadata: partial.metadata ?? null,
    attachments: partial.attachments ?? null,
    createdAt: partial.createdAt ?? new Date().toISOString()
  };
}

test("normalizeTranscriptForModel drops orphan tool results and duplicate tool uses", () => {
  const messages: TranscriptMessageSnapshot[] = [
    makeMessage({
      sequenceNo: 1,
      role: "tool",
      kind: "tool_result",
      contentText: "orphan",
      contentJson: { toolCallId: "tool_a", toolName: "Read" }
    }),
    makeMessage({
      sequenceNo: 2,
      role: "assistant",
      kind: "tool_use",
      contentText: "Reading file",
      contentJson: {
        toolCallId: "tool_b",
        toolName: "Read",
        input: { file_path: "/tmp/a.txt" }
      }
    }),
    makeMessage({
      sequenceNo: 3,
      role: "assistant",
      kind: "tool_use",
      contentText: "Duplicate read",
      contentJson: {
        toolCallId: "tool_b",
        toolName: "Read",
        input: { file_path: "/tmp/a.txt" }
      }
    }),
    makeMessage({
      sequenceNo: 4,
      role: "tool",
      kind: "tool_result",
      contentText: "file contents",
      contentJson: { toolCallId: "tool_b", toolName: "Read" }
    })
  ];

  const normalized = normalizeTranscriptForModel(messages);

  assert.equal(normalized.droppedOrphanToolResults, 1);
  assert.equal(normalized.droppedDuplicateToolUses, 1);
  assert.deepEqual(normalized.messages, [
    {
      role: "assistant",
      content: "Reading file",
      tool_calls: [
        {
          id: "tool_b",
          type: "function",
          function: {
            name: "Read",
            arguments: JSON.stringify({ file_path: "/tmp/a.txt" })
          }
        }
      ]
    },
    {
      role: "tool",
      tool_call_id: "tool_b",
      content: "file contents"
    }
  ]);
});

test("normalizeTranscriptForModel clears simulated tool-use narration content", () => {
  const messages: TranscriptMessageSnapshot[] = [
    makeMessage({
      sequenceNo: 1,
      role: "assistant",
      kind: "tool_use",
      contentText: "Calling Bash<arg_key>command</arg_key><arg_value>pwd</arg_value>",
      contentJson: {
        toolCallId: "tool_c",
        toolName: "Bash",
        input: { command: "pwd" }
      }
    }),
    makeMessage({
      sequenceNo: 2,
      role: "tool",
      kind: "tool_result",
      contentText: "/tmp/workspace",
      contentJson: { toolCallId: "tool_c", toolName: "Bash" }
    })
  ];

  const normalized = normalizeTranscriptForModel(messages);

  assert.deepEqual(normalized.messages, [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "tool_c",
          type: "function",
          function: {
            name: "Bash",
            arguments: JSON.stringify({ command: "pwd" })
          }
        }
      ]
    },
    {
      role: "tool",
      tool_call_id: "tool_c",
      content: "/tmp/workspace"
    }
  ]);
});

test("normalizeTranscriptForModel microcompacts only older long tool results", () => {
  const messages: TranscriptMessageSnapshot[] = [];

  messages.push(
    makeMessage({
      sequenceNo: 1,
      role: "assistant",
      kind: "tool_use",
      contentText: "Running a large bash command",
      contentJson: {
        toolCallId: "tool_1",
        toolName: "Bash",
        input: { command: "node -e \"process.stdout.write('step-1:' + 'x'.repeat(12050))\"" }
      }
    })
  );
  messages.push(
    makeMessage({
      sequenceNo: 2,
      role: "tool",
      kind: "tool_result",
      contentText: "x".repeat(12050),
      contentJson: { toolCallId: "tool_1", toolName: "Bash" }
    })
  );

  for (let index = 2; index <= 9; index += 1) {
    const toolCallId = `tool_${index}`;
    messages.push(
      makeMessage({
        sequenceNo: index * 2 - 1,
        role: "assistant",
        kind: "tool_use",
        contentText: `Running step ${index}`,
        contentJson: {
          toolCallId,
          toolName: "Bash",
          input: { command: `echo step-${index}` }
        }
      })
    );
    messages.push(
      makeMessage({
        sequenceNo: index * 2,
        role: "tool",
        kind: "tool_result",
        contentText: `step-${index}`,
        contentJson: { toolCallId, toolName: "Bash" }
      })
    );
  }

  const normalized = normalizeTranscriptForModel(messages);
  const toolContents = normalized.messages
    .filter((message) => message.role === "tool")
    .map((message) => message.content);

  assert.equal(normalized.compactedToolResults, 1);
  assert.match(toolContents[0] ?? "", /compact/);
  assert.match(toolContents[0] ?? "", /step-1/);
  assert.equal(toolContents.at(-1), "step-9");
  assert.ok((toolContents[0] ?? "").length < 2_000);
});

test("normalizeTranscriptForModel projects collapsed views for older completed tool calls when collapseContext is enabled", () => {
  const messages: TranscriptMessageSnapshot[] = [];

  // 生成 10 个工具调用轮次
  for (let i = 1; i <= 10; i += 1) {
    const toolCallId = `call_${i}`;
    messages.push(
      makeMessage({
        sequenceNo: i * 2 - 1,
        role: "assistant",
        kind: "tool_use",
        contentText: `Reading file ${i}`,
        contentJson: {
          toolCallId,
          toolName: "Read",
          input: { file_path: `/src/file_${i}.ts` }
        }
      })
    );
    messages.push(
      makeMessage({
        sequenceNo: i * 2,
        role: "tool",
        kind: "tool_result",
        contentText: `Content of file ${i} with long implementation details...`,
        contentJson: { toolCallId, toolName: "Read" }
      })
    );
  }

  // 开启 collapseContext，门槛设为 4 个（即最近 4 个保持完整，前 6 个折叠）
  const normalized = normalizeTranscriptForModel(messages, {
    collapseContext: true,
    collapseThresholdToolCalls: 4
  });

  assert.equal(normalized.collapsedToolCalls, 6);
  const toolMessages = normalized.messages.filter((m) => m.role === "tool");
  assert.equal(toolMessages.length, 10);

  // 前 6 个应该包含 <collapsed_tool_call
  assert.ok(toolMessages[0].content.includes("<collapsed_tool_call"));
  assert.ok(toolMessages[0].content.includes('tool="Read"'));
  assert.ok(toolMessages[5].content.includes("<collapsed_tool_call"));

  // 后 4 个保持原始输出
  assert.ok(!toolMessages[6].content.includes("<collapsed_tool_call"));
  assert.ok(toolMessages[9].content.includes("Content of file 10"));
});

test("normalizeTranscriptForModel does not collapse tool calls when collapseContext is disabled by default", () => {
  const messages: TranscriptMessageSnapshot[] = [];

  for (let i = 1; i <= 10; i += 1) {
    const toolCallId = `call_${i}`;
    messages.push(
      makeMessage({
        sequenceNo: i * 2 - 1,
        role: "assistant",
        kind: "tool_use",
        contentText: `Reading file ${i}`,
        contentJson: {
          toolCallId,
          toolName: "Read",
          input: { file_path: `/src/file_${i}.ts` }
        }
      })
    );
    messages.push(
      makeMessage({
        sequenceNo: i * 2,
        role: "tool",
        kind: "tool_result",
        contentText: `Full content of file ${i}`,
        contentJson: { toolCallId, toolName: "Read" }
      })
    );
  }

  // 默认不传 collapseContext
  const normalized = normalizeTranscriptForModel(messages);

  assert.equal(normalized.collapsedToolCalls, 0);
  const toolMessages = normalized.messages.filter((m) => m.role === "tool");
  assert.equal(toolMessages.length, 10);
  for (let i = 0; i < 10; i += 1) {
    assert.ok(!toolMessages[i].content.includes("<collapsed_tool_call"));
  }
});

test("normalizeTranscriptForModel projects multimodal image content for recent turns and degrades older turns", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-img-test-"));
  const imgPath1 = path.join(tmpDir, "img1.png");
  const imgPath2 = path.join(tmpDir, "img2.png");
  const imgBuffer1 = Buffer.from("fake-png-1-bytes");
  const imgBuffer2 = Buffer.from("fake-png-2-bytes");
  fs.writeFileSync(imgPath1, imgBuffer1);
  fs.writeFileSync(imgPath2, imgBuffer2);

  try {
    const messages: TranscriptMessageSnapshot[] = [
      makeMessage({
        id: "msg_user_1",
        sequenceNo: 1,
        role: "user",
        kind: "text",
        contentText: "First turn with old image",
        attachments: [
          {
            assetId: "asset_1",
            workspaceId: "ws_1",
            sessionId: "session_1",
            name: "img1.png",
            originalName: "img1.png",
            attachmentType: "local_file",
            attachmentUri: imgPath1,
            mimeType: "image/png",
            extension: "png",
            sizeBytes: imgBuffer1.length,
            sha256: null,
            source: "user_upload",
            previewKind: "image",
            storagePath: imgPath1,
            textPreview: null,
            createdAt: new Date().toISOString()
          }
        ]
      }),
      makeMessage({
        sequenceNo: 2,
        role: "assistant",
        kind: "text",
        contentText: "I saw your first image."
      }),
      makeMessage({
        id: "msg_user_2",
        sequenceNo: 3,
        role: "user",
        kind: "text",
        contentText: "Second turn with recent image",
        attachments: [
          {
            assetId: "asset_2",
            workspaceId: "ws_1",
            sessionId: "session_1",
            name: "img2.png",
            originalName: "img2.png",
            attachmentType: "local_file",
            attachmentUri: imgPath2,
            mimeType: "image/png",
            extension: "png",
            sizeBytes: imgBuffer2.length,
            sha256: null,
            source: "user_upload",
            previewKind: "image",
            storagePath: imgPath2,
            textPreview: null,
            createdAt: new Date().toISOString()
          }
        ]
      })
    ];

    // maxRecentImageUserTurns: 1 -> 第1条用户消息应降级为占位符，第2条用户消息保留完整的 base64 image part
    const normalized = normalizeTranscriptForModel(messages, { maxRecentImageUserTurns: 1 });
    const userMessages = normalized.messages.filter((m) => m.role === "user");
    assert.equal(userMessages.length, 2);

    // 第 1 条是纯文本加降级占位符
    assert.equal(typeof userMessages[0].content, "string");
    assert.ok((userMessages[0].content as string).includes("[Image: img1.png (previously provided)]"));

    // 第 2 条是多模态数组
    assert.ok(Array.isArray(userMessages[1].content));
    const parts = userMessages[1].content as Array<{ type: string; [key: string]: unknown }>;
    assert.equal(parts.length, 2);
    assert.equal(parts[0].type, "text");
    assert.equal(parts[1].type, "image");
    assert.equal(parts[1].dataBase64, imgBuffer2.toString("base64"));
    assert.equal(parts[1].mimeType, "image/png");

    // includeImages: false 场景
    const normalizedNoImages = normalizeTranscriptForModel(messages, { includeImages: false });
    const userMessagesNoImg = normalizedNoImages.messages.filter((m) => m.role === "user");
    assert.equal(typeof userMessagesNoImg[1].content, "string");
    assert.ok((userMessagesNoImg[1].content as string).includes("[Image: img2.png]"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("normalizeTranscriptForModel preserves image in latest user turn across long tool call chains (> 10 tool messages)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-long-toolchain-img-"));
  const imgPath = path.join(tmpDir, "active.png");
  const imgBuffer = Buffer.from("active-turn-png-bytes");
  fs.writeFileSync(imgPath, imgBuffer);

  try {
    const messages: TranscriptMessageSnapshot[] = [
      makeMessage({
        id: "msg_user_active",
        sequenceNo: 1,
        role: "user",
        kind: "text",
        contentText: "Fix this screenshot error",
        attachments: [
          {
            assetId: "asset_active",
            workspaceId: "ws_1",
            sessionId: "session_1",
            name: "active.png",
            originalName: "active.png",
            attachmentType: "local_file",
            attachmentUri: imgPath,
            mimeType: "image/png; charset=binary",
            extension: "png",
            sizeBytes: imgBuffer.length,
            sha256: null,
            source: "user_upload",
            previewKind: "image",
            storagePath: imgPath,
            textPreview: null,
            createdAt: new Date().toISOString()
          }
        ]
      })
    ];

    // 模拟接下来执行了 6 轮工具调用（共 12 条 tool_use + tool_result 消息），消息总距离达到 12
    for (let i = 1; i <= 6; i += 1) {
      messages.push(
        makeMessage({
          id: `msg_assistant_tool_${i}`,
          sequenceNo: 1 + i * 2 - 1,
          role: "assistant",
          kind: "tool_use",
          contentText: `Calling Tool ${i}`,
          contentJson: {
            tool_calls: [
              {
                id: `call_${i}`,
                type: "function",
                function: {
                  name: "Read",
                  arguments: JSON.stringify({ path: `file${i}.ts` })
                }
              }
            ]
          }
        }),
        makeMessage({
          id: `msg_tool_result_${i}`,
          sequenceNo: 1 + i * 2,
          role: "tool",
          kind: "tool_result",
          contentText: `Result from Tool ${i}`,
          metadata: {
            tool_call_id: `call_${i}`,
            tool_name: "Read"
          }
        })
      );
    }

    // 即使距离该用户消息已经超过了 12 条消息，由于它是当前最新的用户轮次，其图片必须完整保留
    const normalized = normalizeTranscriptForModel(messages);
    const userMessages = normalized.messages.filter((m) => m.role === "user");
    assert.equal(userMessages.length, 1);
    assert.ok(Array.isArray(userMessages[0].content));

    const parts = userMessages[0].content as Array<{ type: string; [key: string]: unknown }>;
    assert.equal(parts.length, 2);
    assert.equal(parts[0].type, "text");
    assert.equal(parts[1].type, "image");
    assert.equal(parts[1].dataBase64, imgBuffer.toString("base64"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("normalizeTranscriptForModel guards against unsupported MIME types and empty text messages", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-guard-test-"));
  const validImgPath = path.join(tmpDir, "valid.jpg");
  const svgPath = path.join(tmpDir, "icon.svg");
  fs.writeFileSync(validImgPath, Buffer.from("fake-jpg"));
  fs.writeFileSync(svgPath, Buffer.from("<svg></svg>"));

  try {
    const messages: TranscriptMessageSnapshot[] = [
      makeMessage({
        id: "msg_user_no_text",
        sequenceNo: 1,
        role: "user",
        kind: "text",
        contentText: "", // 空文本纯图片
        attachments: [
          {
            assetId: "asset_valid",
            workspaceId: "ws_1",
            sessionId: "session_1",
            name: "valid.jpg",
            originalName: "valid.jpg",
            attachmentType: "local_file",
            attachmentUri: validImgPath,
            mimeType: "image/jpg", // 应该被归一化为 image/jpeg
            extension: "jpg",
            sizeBytes: 8,
            sha256: null,
            source: "user_upload",
            previewKind: "image",
            storagePath: validImgPath,
            textPreview: null,
            createdAt: new Date().toISOString()
          },
          {
            assetId: "asset_svg",
            workspaceId: "ws_1",
            sessionId: "session_1",
            name: "icon.svg",
            originalName: "icon.svg",
            attachmentType: "local_file",
            attachmentUri: svgPath,
            mimeType: "image/svg+xml", // 不支持的图片格式，应降级为占位符
            extension: "svg",
            sizeBytes: 13,
            sha256: null,
            source: "user_upload",
            previewKind: "image",
            storagePath: svgPath,
            textPreview: null,
            createdAt: new Date().toISOString()
          }
        ]
      })
    ];

    const normalized = normalizeTranscriptForModel(messages);
    assert.equal(normalized.messages.length, 1);
    const userMsg = normalized.messages[0];
    assert.equal(userMsg.role, "user");
    assert.ok(Array.isArray(userMsg.content));

    const parts = userMsg.content as Array<{ type: string; [key: string]: unknown }>;
    // 应该包含自动保底的提示文本和 SVG 占位符
    assert.equal(parts[0].type, "text");
    assert.ok((parts[0].text as string).includes("请查看附带的图片"));
    assert.ok((parts[0].text as string).includes("[Image: icon.svg (unsupported format: image/svg+xml)]"));

    // valid.jpg 应该被正确编码且 mimeType 规范化为 image/jpeg
    assert.equal(parts[1].type, "image");
    assert.equal(parts[1].mimeType, "image/jpeg");
    assert.equal(parts[1].dataBase64, Buffer.from("fake-jpg").toString("base64"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("normalizeTranscriptForModel merges consecutive assistant tool_use messages for OpenAI protocol compliance", () => {
  const messages: TranscriptMessageSnapshot[] = [
    makeMessage({
      sequenceNo: 1,
      role: "user",
      kind: "text",
      contentText: "Read both files"
    }),
    makeMessage({
      sequenceNo: 2,
      role: "assistant",
      kind: "tool_use",
      contentText: "Reading files in parallel.",
      contentJson: {
        toolCallId: "call_1",
        toolName: "Read",
        input: { file_path: "/tmp/a.ts" }
      }
    }),
    makeMessage({
      sequenceNo: 3,
      role: "assistant",
      kind: "tool_use",
      contentText: "",
      contentJson: {
        toolCallId: "call_2",
        toolName: "Read",
        input: { file_path: "/tmp/b.ts" }
      }
    }),
    makeMessage({
      sequenceNo: 4,
      role: "user",
      kind: "tool_result",
      contentText: "content a",
      contentJson: { toolCallId: "call_1", toolName: "Read" }
    }),
    makeMessage({
      sequenceNo: 5,
      role: "user",
      kind: "tool_result",
      contentText: "content b",
      contentJson: { toolCallId: "call_2", toolName: "Read" }
    })
  ];

  const normalized = normalizeTranscriptForModel(messages);
  assert.equal(normalized.droppedDuplicateToolUses, 0);
  assert.equal(normalized.droppedOrphanToolResults, 0);
  assert.deepEqual(normalized.messages, [
    {
      role: "user",
      content: "Read both files"
    },
    {
      role: "assistant",
      content: "Reading files in parallel.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: {
            name: "Read",
            arguments: JSON.stringify({ file_path: "/tmp/a.ts" })
          }
        },
        {
          id: "call_2",
          type: "function",
          function: {
            name: "Read",
            arguments: JSON.stringify({ file_path: "/tmp/b.ts" })
          }
        }
      ]
    },
    {
      role: "tool",
      tool_call_id: "call_1",
      content: "content a"
    },
    {
      role: "tool",
      tool_call_id: "call_2",
      content: "content b"
    }
  ]);
});

test("normalizeTranscriptForModel advances collapse boundary in cache-friendly steps when collapseStepSize > 1", () => {
  const buildToolPairs = (count: number): TranscriptMessageSnapshot[] => {
    const list: TranscriptMessageSnapshot[] = [];
    for (let i = 1; i <= count; i += 1) {
      list.push(
        makeMessage({
          id: `use_${i}`,
          sequenceNo: i * 2 - 1,
          role: "assistant",
          kind: "tool_use",
          contentText: "",
          contentJson: {
            toolCallId: `call_${i}`,
            toolName: "Read",
            input: { file_path: `/tmp/file_${i}.ts` }
          }
        }),
        makeMessage({
          id: `res_${i}`,
          sequenceNo: i * 2,
          role: "tool",
          kind: "tool_result",
          contentText: `result body ${i}`,
          contentJson: { toolCallId: `call_${i}`, toolName: "Read" }
        })
      );
    }
    return list;
  };

  // threshold=12, step=6: 13..17 个工具调用期间折叠数稳定保持为 0；达到 18 时一次性推进到 6
  const at15 = normalizeTranscriptForModel(buildToolPairs(15), {
    collapseContext: true,
    collapseThresholdToolCalls: 12,
    collapseStepSize: 6
  });
  const at17 = normalizeTranscriptForModel(buildToolPairs(17), {
    collapseContext: true,
    collapseThresholdToolCalls: 12,
    collapseStepSize: 6
  });
  const at18 = normalizeTranscriptForModel(buildToolPairs(18), {
    collapseContext: true,
    collapseThresholdToolCalls: 12,
    collapseStepSize: 6
  });

  assert.equal(at15.collapsedToolCalls, 0);
  assert.equal(at17.collapsedToolCalls, 0);
  assert.equal(at18.collapsedToolCalls, 6);
});

test("normalizeTranscriptForModel filters system summary markers and preserves artifact path in collapsed tool results", () => {
  const messages: TranscriptMessageSnapshot[] = [
    {
      id: "msg_sys_summary",
      sessionId: "s_1",
      sequenceNo: 1,
      role: "system",
      kind: "summary",
      contentText: "已为模型上下文 compact transcript。",
      createdAt: "2026-04-15T00:00:00.000Z"
    },
    {
      id: "msg_u1",
      sessionId: "s_1",
      sequenceNo: 2,
      role: "user",
      kind: "text",
      contentText: "check file",
      createdAt: "2026-04-15T00:00:01.000Z"
    },
    {
      id: "msg_use_1",
      sessionId: "s_1",
      sequenceNo: 3,
      role: "assistant",
      kind: "tool_use",
      content: [{ type: "tool_use", id: "call_1", name: "Read", input: { file_path: "/repo/a.ts" } }],
      contentText: "",
      createdAt: "2026-04-15T00:00:02.000Z"
    },
    {
      id: "msg_res_1",
      sessionId: "s_1",
      sequenceNo: 4,
      role: "user",
      kind: "tool_result",
      content: [{ type: "tool_result", tool_use_id: "call_1", tool_name: "Read", content: "const a = 1;" }],
      contentText: "const a = 1;",
      metadata: {
        toolCallId: "call_1",
        toolName: "Read",
        artifact: { path: "/tmp/artifacts/read_1.txt" }
      },
      createdAt: "2026-04-15T00:00:03.000Z"
    },
    {
      id: "msg_use_2",
      sessionId: "s_1",
      sequenceNo: 5,
      role: "assistant",
      kind: "tool_use",
      content: [{ type: "tool_use", id: "call_2", name: "Read", input: { file_path: "/repo/b.ts" } }],
      contentText: "",
      createdAt: "2026-04-15T00:00:04.000Z"
    },
    {
      id: "msg_res_2",
      sessionId: "s_1",
      sequenceNo: 6,
      role: "user",
      kind: "tool_result",
      content: [{ type: "tool_result", tool_use_id: "call_2", tool_name: "Read", content: "const b = 2;" }],
      contentText: "const b = 2;",
      createdAt: "2026-04-15T00:00:05.000Z"
    }
  ];

  const normalized = normalizeTranscriptForModel(messages, {
    collapseContext: true,
    collapseThresholdToolCalls: 1
  });

  // system/summary 不应进入模型消息
  assert.equal(normalized.messages.some((m) => m.role === "system"), false);
  const firstToolMsg = normalized.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_1");
  assert.ok(firstToolMsg && firstToolMsg.role === "tool");
  assert.match(firstToolMsg.content, /artifact="\/tmp\/artifacts\/read_1\.txt"/);
});

test("normalizeTranscriptForModel preserves latest user image across role=user tool_results and merges interleaved assistant text", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-msg-proto-"));
  const imagePath = path.join(tempDir, "shot.png");
  fs.writeFileSync(imagePath, Buffer.from("89504e470d0a1a0a", "hex"));

  try {
    const messages: TranscriptMessageSnapshot[] = [
      {
        id: "u_1",
        sessionId: "s_1",
        sequenceNo: 1,
        role: "user",
        kind: "text",
        contentText: "请看这张截图",
        attachments: [
          {
            assetId: "att_1",
            workspaceId: "ws_1",
            sessionId: "s_1",
            name: "shot.png",
            originalName: "shot.png",
            attachmentType: "local_file",
            attachmentUri: imagePath,
            mimeType: "image/png",
            extension: "png",
            sizeBytes: 8,
            sha256: null,
            source: "user_upload",
            previewKind: "image",
            storagePath: imagePath,
            textPreview: null,
            createdAt: "2026-04-15T00:00:00.000Z"
          }
        ],
        createdAt: "2026-04-15T00:00:00.000Z"
      },
      {
        id: "a_use_1",
        sessionId: "s_1",
        sequenceNo: 2,
        role: "assistant",
        kind: "tool_use",
        content: [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "/a.ts" } }],
        contentText: "",
        createdAt: "2026-04-15T00:00:01.000Z"
      },
      {
        id: "a_mid_text",
        sessionId: "s_1",
        sequenceNo: 3,
        role: "assistant",
        kind: "text",
        contentText: "继续读取下一个文件",
        createdAt: "2026-04-15T00:00:02.000Z"
      },
      {
        id: "a_use_2",
        sessionId: "s_1",
        sequenceNo: 4,
        role: "assistant",
        kind: "tool_use",
        content: [{ type: "tool_use", id: "c2", name: "Read", input: { file_path: "/b.ts" } }],
        contentText: "",
        createdAt: "2026-04-15T00:00:03.000Z"
      },
      {
        id: "tr_1",
        sessionId: "s_1",
        sequenceNo: 5,
        role: "user",
        kind: "tool_result",
        content: [{ type: "tool_result", tool_use_id: "c1", tool_name: "Read", content: "A" }],
        contentText: "A",
        createdAt: "2026-04-15T00:00:04.000Z"
      },
      {
        id: "tr_2",
        sessionId: "s_1",
        sequenceNo: 6,
        role: "user",
        kind: "tool_result",
        content: [{ type: "tool_result", tool_use_id: "c2", tool_name: "Read", content: "B" }],
        contentText: "B",
        createdAt: "2026-04-15T00:00:05.000Z"
      },
      {
        id: "a_err",
        sessionId: "s_1",
        sequenceNo: 7,
        role: "assistant",
        kind: "error",
        contentText: "Non-tool runtime warning",
        createdAt: "2026-04-15T00:00:06.000Z"
      }
    ];

    const normalized = normalizeTranscriptForModel(messages, { maxRecentImageUserTurns: 2 });
    // 用户图片在 2 条 role=user tool_result 之后仍应保留为 image block
    const userMsg = normalized.messages[0];
    assert.equal(userMsg?.role, "user");
    assert.ok(Array.isArray(userMsg.content) && userMsg.content.some((p) => p.type === "image"));

    // tool_use 之间夹杂的 assistant 文本应合并入同一条 assistant(tool_calls)，保证紧跟 tool 响应
    const assistantCallMsg = normalized.messages[1];
    assert.equal(assistantCallMsg?.role, "assistant");
    assert.equal(assistantCallMsg.tool_calls?.length, 2);
    assert.equal(normalized.messages[2]?.role, "tool");
    assert.equal(normalized.messages[3]?.role, "tool");

    // 非工具的 assistant/error 不应被误计为 orphan tool result
    assert.equal(normalized.droppedOrphanToolResults, 0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("normalizeTranscriptForModel preserves full tool results when microcompactEnabled is false and excludes bookkeeping tools from recent window", () => {
  const messages: TranscriptMessageSnapshot[] = [];
  const longCode = "export const value = 1;\n".repeat(600); // > 10,000 chars

  messages.push(
    makeMessage({
      sequenceNo: 1,
      role: "assistant",
      kind: "tool_use",
      contentText: "Reading core file",
      contentJson: {
        toolCallId: "read_1",
        toolName: "Read",
        input: { file_path: "/src/core.ts" }
      }
    }),
    makeMessage({
      sequenceNo: 2,
      role: "tool",
      kind: "tool_result",
      contentText: longCode,
      contentJson: { toolCallId: "read_1", toolName: "Read" }
    })
  );

  // 追加 10 次 TaskUpdate（管理类工具）与 2 次 Grep（实质工具）
  let seq = 3;
  for (let i = 1; i <= 10; i += 1) {
    messages.push(
      makeMessage({
        sequenceNo: seq++,
        role: "assistant",
        kind: "tool_use",
        contentText: "",
        contentJson: { toolCallId: `task_${i}`, toolName: "TaskUpdate", input: { status: "running" } }
      }),
      makeMessage({
        sequenceNo: seq++,
        role: "tool",
        kind: "tool_result",
        contentText: "updated",
        contentJson: { toolCallId: `task_${i}`, toolName: "TaskUpdate" }
      })
    );
  }
  for (let i = 1; i <= 2; i += 1) {
    messages.push(
      makeMessage({
        sequenceNo: seq++,
        role: "assistant",
        kind: "tool_use",
        contentText: "",
        contentJson: { toolCallId: `grep_${i}`, toolName: "Grep", input: { pattern: "value" } }
      }),
      makeMessage({
        sequenceNo: seq++,
        role: "tool",
        kind: "tool_result",
        contentText: "match",
        contentJson: { toolCallId: `grep_${i}`, toolName: "Grep" }
      })
    );
  }

  // 即使开启 microcompact，因为 TaskUpdate 不计入实质工具窗口，read_1 仍在最近 8 个实质工具内，不应被截断
  const withMicrocompact = normalizeTranscriptForModel(messages, {
    microcompactEnabled: true,
    recentToolResultCount: 8
  });
  assert.equal(withMicrocompact.compactedToolResults, 0);
  const firstToolWithMicro = withMicrocompact.messages.find((m) => m.role === "tool");
  assert.equal(firstToolWithMicro?.content, longCode);

  // 关闭 microcompact 时，即使 recentToolResultCount=0 也不应截断历史长输出
  const withoutMicrocompact = normalizeTranscriptForModel(messages, {
    microcompactEnabled: false,
    recentToolResultCount: 0
  });
  assert.equal(withoutMicrocompact.compactedToolResults, 0);
  const firstToolWithoutMicro = withoutMicrocompact.messages.find((m) => m.role === "tool");
  assert.equal(firstToolWithoutMicro?.content, longCode);
});

test("normalizeTranscriptForModel protects recent large bookkeeping tools from microcompact while collapsing older ones", () => {
  const messages: TranscriptMessageSnapshot[] = [];
  const hugeSkillList = "skill-item-entry\n".repeat(800); // > 10,000 chars
  let seq = 1;

  // 先写入 1 条旧 TaskUpdate + 5 次 Read（实质工具），随后最新 1 条超长 SkillList
  messages.push(
    makeMessage({
      sequenceNo: seq++,
      role: "assistant",
      kind: "tool_use",
      contentText: "",
      contentJson: { toolCallId: "old_task_1", toolName: "TaskUpdate", input: { status: "running" } }
    }),
    makeMessage({
      sequenceNo: seq++,
      role: "tool",
      kind: "tool_result",
      contentText: "old task update",
      contentJson: { toolCallId: "old_task_1", toolName: "TaskUpdate" }
    })
  );
  for (let i = 1; i <= 5; i += 1) {
    messages.push(
      makeMessage({
        sequenceNo: seq++,
        role: "assistant",
        kind: "tool_use",
        contentText: "",
        contentJson: { toolCallId: `read_${i}`, toolName: "Read", input: { file_path: `/src/f${i}.ts` } }
      }),
      makeMessage({
        sequenceNo: seq++,
        role: "tool",
        kind: "tool_result",
        contentText: `content_${i}`,
        contentJson: { toolCallId: `read_${i}`, toolName: "Read" }
      })
    );
  }
  messages.push(
    makeMessage({
      sequenceNo: seq++,
      role: "assistant",
      kind: "tool_use",
      contentText: "",
      contentJson: { toolCallId: "skill_list_latest", toolName: "SkillList", input: {} }
    }),
    makeMessage({
      sequenceNo: seq++,
      role: "tool",
      kind: "tool_result",
      contentText: hugeSkillList,
      contentJson: { toolCallId: "skill_list_latest", toolName: "SkillList" }
    })
  );

  // collapseThresholdToolCalls=3 意味着实质工具 read_1、read_2 及之前的 old_task_1 会被折叠；
  // 但最新执行的超长 SkillList 处于保留边界之后，不应被 microcompact 截断。
  const normalized = normalizeTranscriptForModel(messages, {
    microcompactEnabled: true,
    collapseContext: true,
    recentToolResultCount: 3,
    collapseThresholdToolCalls: 3
  });
  assert.equal(normalized.compactedToolResults, 0);
  const oldTaskMsg = normalized.messages.find((m) => m.role === "tool" && m.tool_call_id === "old_task_1");
  const latestSkillListMsg = normalized.messages.find(
    (m) => m.role === "tool" && m.tool_call_id === "skill_list_latest"
  );
  assert.match(String(oldTaskMsg?.content), /^<collapsed_tool_call /);
  assert.equal(latestSkillListMsg?.content, hugeSkillList);
});
