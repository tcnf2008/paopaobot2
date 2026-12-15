import fs from "node:fs";
import path from "node:path";
import {
  getTranscriptMessageMetadata,
  getTranscriptMessageText,
  getTranscriptToolInput,
  getTranscriptToolResultText,
  sanitizeAssistantTextForDisplay
} from "@paopao/shared";
import type { AttachmentAssetSnapshot, TranscriptMessageSnapshot, TranscriptThinkingContentBlock } from "@paopao/shared";
import type {
  QueryProtocolContentPart,
  QueryProtocolImageContentPart,
  QueryProtocolMessage
} from "../planning/prompt.ts";
import {
  getToolCallId,
  getToolName,
  isToolResultMessage,
  type TranscriptNormalizationIssue
} from "./transcriptProtocol.ts";

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const DEFAULT_TOOL_RESULT_CHAR_BUDGET = 10_000;
const DEFAULT_TOOL_RESULT_PREVIEW_CHARS = 1_000;
const DEFAULT_COLLAPSE_PREVIEW_CHARS = 480;
const DEFAULT_RECENT_TOOL_RESULT_COUNT = 8;
const DEFAULT_COLLAPSE_THRESHOLD_TOOL_CALLS = 12;

// 管理类/索引类轻量工具不挤占实质内容工具（Read/Grep/Bash/WebFetch 等）的近期保留窗口
const BOOKKEEPING_TOOL_NAMES = new Set([
  "BashOutput",
  "SkillList"
]);

export type TranscriptProtocolNormalization = {
  messages: QueryProtocolMessage[];
  droppedDuplicateToolUses: number;
  droppedOrphanToolResults: number;
  compactedToolResults: number;
  collapsedToolCalls: number;
  issues: TranscriptNormalizationIssue[];
};

type ToolUseMetadata = {
  toolName: string | null;
  inputSummary: string | null;
  input: Record<string, unknown> | null;
};

function truncateText(value: string, maxChars: number): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxChars) {
    return normalized;
  }

  return `${normalized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function buildAttachmentSummaryFromList(attachments: AttachmentAssetSnapshot[]): string | null {
  if (!attachments || attachments.length === 0) {
    return null;
  }

  const lines = attachments.map((attachment, index) => {
    const previewLine = attachment.textPreview
      ? `\n   - text_preview: ${truncateText(attachment.textPreview, 180)}`
      : "";

    return [
      `${index + 1}. ${attachment.name}`,
      `   - attachment_id: ${attachment.assetId}`,
      `   - attachment_type: ${attachment.attachmentType}`,
      `   - attachment_uri: ${attachment.attachmentUri}`,
      `   - mime_type: ${attachment.mimeType}`,
      `   - size_bytes: ${attachment.sizeBytes}`,
      `   - preview_kind: ${attachment.previewKind}`,
      previewLine ? previewLine.slice(1) : null
    ]
      .filter(Boolean)
      .join("\n");
  });

  return ["Attachments:", ...lines].join("\n");
}

function buildAttachmentSummary(message: TranscriptMessageSnapshot): string | null {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  return buildAttachmentSummaryFromList(attachments);
}

const SUPPORTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
]);

const MAX_IMAGE_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_CACHED_IMAGE_BASE64_ENTRIES = 16;
const MAX_CACHED_IMAGE_BASE64_BYTES = 32 * 1024 * 1024; // 32 MB

// 按 (storagePath, mtimeMs, size) 缓存已编码的图片 Base64，带条目数与总字节数双上限 LRU 驱逐
const imageBase64Cache = new Map<string, string>();
let imageBase64CacheTotalBytes = 0;

function readCachedImageBase64(storagePath: string, stats: fs.Stats): string {
  const cacheKey = `${storagePath}:${stats.mtimeMs}:${stats.size}`;
  const cached = imageBase64Cache.get(cacheKey);
  if (cached !== undefined) {
    // LRU touch
    imageBase64Cache.delete(cacheKey);
    imageBase64Cache.set(cacheKey, cached);
    return cached;
  }

  const encoded = fs.readFileSync(storagePath).toString("base64");
  if (encoded.length <= MAX_CACHED_IMAGE_BASE64_BYTES) {
    imageBase64Cache.set(cacheKey, encoded);
    imageBase64CacheTotalBytes += encoded.length;
    while (
      imageBase64Cache.size > MAX_CACHED_IMAGE_BASE64_ENTRIES ||
      imageBase64CacheTotalBytes > MAX_CACHED_IMAGE_BASE64_BYTES
    ) {
      const oldestKey = imageBase64Cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldestValue = imageBase64Cache.get(oldestKey);
      imageBase64Cache.delete(oldestKey);
      if (oldestValue) {
        imageBase64CacheTotalBytes -= oldestValue.length;
      }
    }
  }
  return encoded;
}

function normalizeImageMimeType(rawMime?: string | null, fileName?: string): string | null {
  let mime = rawMime?.split(";")[0]?.trim().toLowerCase();
  if (mime === "image/jpg") {
    mime = "image/jpeg";
  }
  if (!mime || mime === "application/octet-stream") {
    const ext = fileName?.split(".").pop()?.toLowerCase();
    if (ext === "png") mime = "image/png";
    else if (ext === "jpg" || ext === "jpeg") mime = "image/jpeg";
    else if (ext === "webp") mime = "image/webp";
    else if (ext === "gif") mime = "image/gif";
  }
  return mime && SUPPORTED_IMAGE_MIMES.has(mime) ? mime : null;
}

function processUserMessageContent(
  message: TranscriptMessageSnapshot,
  options?: {
    includeImages?: boolean;
    isRecentImageTurn?: boolean;
  }
): string | QueryProtocolContentPart[] {
  const baseText = getTranscriptMessageText(message).trim();
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  if (attachments.length === 0) {
    return baseText;
  }

  const nonImageAttachments = attachments.filter(
    (att) => att.previewKind !== "image" && !att.mimeType?.startsWith("image/")
  );
  const imageAttachments = attachments.filter(
    (att) => att.previewKind === "image" || att.mimeType?.startsWith("image/")
  );

  const nonImageSummary = nonImageAttachments.length > 0
    ? buildAttachmentSummaryFromList(nonImageAttachments)
    : null;

  const textParts: string[] = [];
  if (baseText) {
    textParts.push(baseText);
  } else if (imageAttachments.length > 0) {
    textParts.push("请查看附带的图片。");
  }
  if (nonImageSummary) {
    textParts.push(nonImageSummary);
  }

  const imageParts: QueryProtocolImageContentPart[] = [];
  const includeImages = options?.includeImages ?? true;
  const isRecentTurn = options?.isRecentImageTurn ?? true;

  for (const img of imageAttachments) {
    const normalizedMime = normalizeImageMimeType(img.mimeType, img.name);
    if (!normalizedMime) {
      textParts.push(`[Image: ${img.name || "image"} (unsupported format: ${img.mimeType || "unknown"})]`);
      continue;
    }

    if (!includeImages) {
      textParts.push(`[Image: ${img.name || "image"}]`);
      continue;
    }

    if (!isRecentTurn) {
      textParts.push(`[Image: ${img.name || "image"} (previously provided)]`);
      continue;
    }

    try {
      if (img.storagePath && fs.existsSync(img.storagePath)) {
        const stats = fs.statSync(img.storagePath);
        if (stats.size <= 0) {
          textParts.push(`[Image: ${img.name || "image"} (empty file)]`);
          continue;
        }
        if (stats.size > MAX_IMAGE_FILE_SIZE_BYTES) {
          textParts.push(`[Image: ${img.name || "image"} (exceeds size limit 10MB)]`);
          continue;
        }

        const dataBase64 = readCachedImageBase64(img.storagePath, stats);
        imageParts.push({
          type: "image",
          mimeType: normalizedMime,
          dataBase64,
          name: img.name
        });
      } else {
        textParts.push(`[Image: ${img.name || "image"} (file unavailable)]`);
      }
    } catch {
      textParts.push(`[Image: ${img.name || "image"} (read error)]`);
    }
  }

  const mergedText = textParts.join("\n\n").trim();

  // 若没有成功解码的图片部分，保持纯字符串返回，确保最大向后兼容
  if (imageParts.length === 0) {
    return mergedText;
  }

  const parts: QueryProtocolContentPart[] = [];
  if (mergedText) {
    parts.push({
      type: "text",
      text: mergedText
    });
  } else {
    // 纯图片保底文本，兼容限制严苛的本地或中转网关
    parts.push({
      type: "text",
      text: "请查看附带的图片。"
    });
  }
  parts.push(...imageParts);
  return parts;
}

function mergeTextWithAttachmentSummary(
  text: string | null | undefined,
  message: TranscriptMessageSnapshot
): string {
  const base = text?.trim() ?? "";
  const attachmentSummary = buildAttachmentSummary(message);
  if (!attachmentSummary) {
    return base;
  }

  return base ? `${base}\n\n${attachmentSummary}` : attachmentSummary;
}

function readArtifactPath(message: TranscriptMessageSnapshot): string | null {
  const metadata = getTranscriptMessageMetadata(message);
  const artifact = metadata?.artifact;
  if (
    artifact &&
    typeof artifact === "object" &&
    typeof (artifact as Record<string, unknown>).path === "string"
  ) {
    return (artifact as Record<string, unknown>).path as string;
  }

  const persistedOutput =
    metadata?.llmContent &&
    typeof metadata.llmContent === "object" &&
    (metadata.llmContent as Record<string, unknown>).persisted_output;
  if (
    persistedOutput &&
    typeof persistedOutput === "object" &&
    typeof (persistedOutput as Record<string, unknown>).path === "string"
  ) {
    return (persistedOutput as Record<string, unknown>).path as string;
  }

  return null;
}

function buildTargetHint(metadata: ToolUseMetadata): string | null {
  const input = metadata.input ?? {};

  switch (metadata.toolName) {
    case "Read":
      return typeof input.file_path === "string" ? `目标：${input.file_path}。` : null;
    case "Bash":
      return typeof input.command === "string"
        ? `命令：${truncateText(input.command, 140)}。`
        : null;
    case "BashOutput":
      return typeof input.process_id === "string"
        ? `进程：${input.process_id}。`
        : "列出当前后台进程。";
    case "KillShell":
      return typeof input.process_id === "string"
        ? `终止进程：${input.process_id}。`
        : null;
    case "Grep": {
      const parts = [
        typeof input.pattern === "string" ? `pattern=${truncateText(input.pattern, 80)}` : null,
        typeof input.path === "string" ? `path=${input.path}` : null
      ].filter(Boolean);
      return parts.length > 0 ? `搜索：${parts.join(", ")}。` : null;
    }
    case "Glob":
      return typeof input.pattern === "string" ? `模式：${input.pattern}。` : null;
    case "WebFetch":
      return typeof input.url === "string" ? `URL：${input.url}。` : null;
    case "WebSearch":
      return typeof input.query === "string"
        ? `查询：${truncateText(input.query, 140)}。`
        : null;
    default:
      return metadata.inputSummary ? `输入：${truncateText(metadata.inputSummary, 140)}。` : null;
  }
}

function shouldMicrocompactToolResult(
  message: TranscriptMessageSnapshot,
  recentToolResultIds: Set<string>,
  charBudget: number
): boolean {
  if (recentToolResultIds.has(message.id) || getTranscriptMessageMetadata(message)?.skipped === true) {
    return false;
  }

  return getTranscriptToolResultText(message).length > charBudget;
}

function compactToolResultContent(
  message: TranscriptMessageSnapshot,
  metadata: ToolUseMetadata,
  maxPreviewChars: number
): string {
  const toolName = getToolName(message) ?? metadata.toolName ?? "tool";
  const preview = truncateText(getTranscriptToolResultText(message), maxPreviewChars);
  const targetHint = buildTargetHint(metadata);
  const artifactPath = readArtifactPath(message);

  return [
    `较早的 ${toolName} 结果已为模型上下文做 compact。`,
    targetHint,
    preview ? `预览：${preview}` : null,
    artifactPath ? `完整输出存储于 ${artifactPath}。` : null
  ]
    .filter(Boolean)
    .join(" ");
}

function extractProtocolThinkingBlocks(
  message: TranscriptMessageSnapshot
): NonNullable<Extract<QueryProtocolMessage, { role: "assistant" }>["thinking_blocks"]> | undefined {
  const blocks = (message.content ?? []).filter(
    (block): block is TranscriptThinkingContentBlock => block.type === "thinking"
  );
  if (blocks.length === 0) {
    return undefined;
  }

  const result: NonNullable<Extract<QueryProtocolMessage, { role: "assistant" }>["thinking_blocks"]> = [];
  for (const block of blocks) {
    if (block.redacted && typeof block.redactedData === "string" && block.redactedData.length > 0) {
      result.push({
        type: "redacted_thinking",
        data: block.redactedData
      });
      continue;
    }
    if (typeof block.signature === "string" && block.signature.length > 0) {
      result.push({
        type: "thinking",
        thinking: block.thinking,
        signature: block.signature
      });
    } else if (block.thinking.trim().length > 0) {
      result.push({
        type: "thinking",
        thinking: block.thinking
      });
    }
  }

  return result.length > 0 ? result : undefined;
}

function extractToolResultImages(
  message: TranscriptMessageSnapshot
): QueryProtocolImageContentPart[] | undefined {
  const llmContent = getTranscriptMessageMetadata(message)?.llmContent;
  if (!llmContent || typeof llmContent !== "object") {
    return undefined;
  }
  const record = llmContent as Record<string, unknown>;
  let filePath: string | null = null;
  let mimeType: string | null = null;

  if (typeof record.screenshot_path === "string" && record.screenshot_path) {
    filePath = record.screenshot_path;
    mimeType = "image/png";
  } else if (record.image_attachment && typeof record.image_attachment === "object") {
    const attachment = record.image_attachment as Record<string, unknown>;
    if (typeof attachment.filePath === "string" && attachment.filePath) {
      filePath = attachment.filePath;
      mimeType = typeof attachment.mimeType === "string" ? attachment.mimeType : null;
    }
  }

  if (!filePath) {
    return undefined;
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 5 * 1024 * 1024) {
      return undefined;
    }
    const ext = path.extname(filePath).toLowerCase();
    const resolvedMime =
      mimeType ??
      (ext === ".jpg" || ext === ".jpeg"
        ? "image/jpeg"
        : ext === ".webp"
          ? "image/webp"
          : ext === ".gif"
            ? "image/gif"
            : "image/png");
    const dataBase64 = readCachedImageBase64(filePath, stat);
    return [
      {
        type: "image",
        mimeType: resolvedMime,
        dataBase64,
        name: path.basename(filePath)
      }
    ];
  } catch {
    return undefined;
  }
}

export function normalizeTranscriptForModel(
  messages: TranscriptMessageSnapshot[],
  options?: {
    issues?: TranscriptNormalizationIssue[];
    /**
     * 是否启用历史超长工具结果的微压缩（默认为 true 保持向后兼容；
     * QueryLoop 在低 Token 水位时应显式传 false，避免未接近上下文上限就过早抹除已读代码并击穿 Prompt Caching）。
     */
    microcompactEnabled?: boolean;
    recentToolResultCount?: number;
    toolResultCharBudget?: number;
    collapseContext?: boolean;
    collapseThresholdToolCalls?: number;
    /**
     * 阶梯式微压缩步长（默认为 1 保持兼容；传入 > 1 如 6 时，历史折叠/微压缩边界按步长批量推进，
     * 避免每多执行 1 个工具就改写历史消息前缀从而击穿 Prompt Caching）。
     */
    collapseStepSize?: number;
    includeImages?: boolean;
    maxRecentImageUserTurns?: number;
  }
): TranscriptProtocolNormalization {
  const normalized: QueryProtocolMessage[] = [];
  const seenToolUseIds = new Set<string>();
  const pendingToolUses = new Map<string, ToolUseMetadata>();
  const toolMessages = messages.filter((message) => isToolResultMessage(message));
  const substantiveToolMessages = toolMessages.filter((message) => {
    const toolName = getToolName(message);
    return !toolName || !BOOKKEEPING_TOOL_NAMES.has(toolName);
  });
  const microcompactEnabled = options?.microcompactEnabled ?? true;
  const recentKeepCount = options?.recentToolResultCount ?? DEFAULT_RECENT_TOOL_RESULT_COUNT;
  const stepSize = Math.max(1, Math.floor(options?.collapseStepSize ?? 1));
  const rawMicrocompactCutoff = Math.max(0, substantiveToolMessages.length - recentKeepCount);
  const stableMicrocompactCutoff =
    stepSize > 1
      ? Math.floor(rawMicrocompactCutoff / stepSize) * stepSize
      : rawMicrocompactCutoff;
  // 按实质工具确定保留边界后，将该边界及之后的所有工具结果（含夹杂或最新的管理类工具如 SkillList/TaskList）
  // 一并纳入近期保护集，避免管理类工具挤占实质工具窗口，同时防止刚执行的超长 SkillList/TaskList 被当场微压缩。
  let protectedToolSlice: TranscriptMessageSnapshot[] = [];
  if (recentKeepCount > 0) {
    const recentSubstantive = substantiveToolMessages.slice(stableMicrocompactCutoff);
    if (recentSubstantive.length > 0) {
      const firstProtectedIndex = toolMessages.findIndex((m) => m.id === recentSubstantive[0].id);
      protectedToolSlice = firstProtectedIndex >= 0 ? toolMessages.slice(firstProtectedIndex) : recentSubstantive;
    } else if (toolMessages.length > 0) {
      protectedToolSlice = toolMessages.slice(-recentKeepCount);
    }
  }
  const recentToolResultIds = new Set(protectedToolSlice.map((message) => message.id));

  const collapseThreshold =
    options?.collapseThresholdToolCalls ??
    options?.recentToolResultCount ??
    DEFAULT_COLLAPSE_THRESHOLD_TOOL_CALLS;
  const rawCollapseCutoff = Math.max(0, substantiveToolMessages.length - collapseThreshold);
  const stableCollapseCutoff =
    stepSize > 1
      ? Math.floor(rawCollapseCutoff / stepSize) * stepSize
      : rawCollapseCutoff;
  // 历史折叠边界同样以实质工具计数按步长推进，但处于该边界及之前的旧管理类工具（如历史 TaskUpdate/SkillList）
  // 随实质工具一起纳入折叠集合，避免长任务中旧管理类工具永不折叠。
  let collapsibleToolSlice: TranscriptMessageSnapshot[] = [];
  if (stableCollapseCutoff > 0) {
    const lastCollapsibleSubstantive = substantiveToolMessages[stableCollapseCutoff - 1];
    const lastCollapsibleIndex = lastCollapsibleSubstantive
      ? toolMessages.findIndex((m) => m.id === lastCollapsibleSubstantive.id)
      : -1;
    collapsibleToolSlice =
      lastCollapsibleIndex >= 0
        ? toolMessages.slice(0, lastCollapsibleIndex + 1)
        : substantiveToolMessages.slice(0, stableCollapseCutoff);
  }
  const collapsibleToolResultIds = new Set(collapsibleToolSlice.map((m) => m.id));

  // 仅统计真实用户输入轮次，排除以 role="user" 落盘的 tool_result / 工具 error 消息，
  // 确保当前轮次的长工具调用链不会误把用户刚上传的截图当成历史轮次丢弃。
  const allUserMessages = messages.filter(
    (message) => message.role === "user" && !isToolResultMessage(message)
  );
  const latestUserMessage = allUserMessages[allUserMessages.length - 1];

  const userMessagesWithImages = allUserMessages.filter(
    (message) =>
      Array.isArray(message.attachments) &&
      message.attachments.some(
        (att) => att.previewKind === "image" || att.mimeType?.startsWith("image/")
      )
  );
  const maxRecentImageTurns = Math.max(1, options?.maxRecentImageUserTurns ?? 2);
  const recentImageMessageIds = new Set<string>();

  // 1. 当前轮次保护：如果会话中最新的用户输入携带了图片，只要用户未发起新一轮输入，
  //    在整个工具调用执行链中（无论中间产生了多少步 assistant/tool 消息），该图片必须始终保留，绝不能中途丢失。
  if (latestUserMessage && userMessagesWithImages.some((m) => m.id === latestUserMessage.id)) {
    recentImageMessageIds.add(latestUserMessage.id);
  }

  // 2. 针对历史用户轮次：基于“用户轮次数（User Turns）”而非物理消息总数进行窗口保留
  const candidateImageMessages = userMessagesWithImages.slice(-1 * maxRecentImageTurns);
  for (const candidate of candidateImageMessages) {
    if (candidate.id === latestUserMessage?.id) {
      continue;
    }
    const userTurnIndex = allUserMessages.findIndex((m) => m.id === candidate.id);
    const userTurnsAgo = allUserMessages.length - 1 - userTurnIndex;
    if (userTurnsAgo < maxRecentImageTurns) {
      recentImageMessageIds.add(candidate.id);
    }
  }

  let droppedDuplicateToolUses = 0;
  let droppedOrphanToolResults = 0;
  let compactedToolResults = 0;
  let collapsedToolCalls = 0;

  for (const message of messages) {
    if (message.role === "assistant" && message.kind === "tool_use") {
      const toolName = getToolName(message);
      const toolCallId = getToolCallId(message);
      if (!toolName || !toolCallId) {
        continue;
      }
      if (seenToolUseIds.has(toolCallId)) {
        droppedDuplicateToolUses += 1;
        continue;
      }

      seenToolUseIds.add(toolCallId);
      pendingToolUses.set(toolCallId, {
        toolName,
        inputSummary:
          typeof getTranscriptMessageMetadata(message)?.inputSummary === "string"
            ? (getTranscriptMessageMetadata(message)?.inputSummary as string)
            : null,
        input: getTranscriptToolInput(message)
      });
      const thinkingBlocks = extractProtocolThinkingBlocks(message);
      const narration = sanitizeAssistantTextForDisplay(getTranscriptMessageText(message) || null, true);
      const nextToolCall = {
        id: toolCallId,
        type: "function" as const,
        function: {
          name: toolName,
          arguments: JSON.stringify(getTranscriptToolInput(message) ?? {})
        }
      };
      // 同一轮多工具调用（或前导 assistant 文本 + tool_use）在 transcript 中可能连续落盘为多条 assistant 消息；
      // 合并到单条 assistant(tool_calls) 消息内，确保 thinking_blocks 保留且紧随其后是对应的 tool 响应，避免触发 400。
      const previous = normalized[normalized.length - 1];
      if (previous && previous.role === "assistant") {
        previous.tool_calls = [...(previous.tool_calls ?? []), nextToolCall];
        if (narration) {
          previous.content = previous.content ? `${previous.content}\n${narration}` : narration;
        }
        if (thinkingBlocks?.length) {
          previous.thinking_blocks = [...(previous.thinking_blocks ?? []), ...thinkingBlocks];
        }
        continue;
      }

      normalized.push({
        role: "assistant",
        content: narration,
        ...(thinkingBlocks ? { thinking_blocks: thinkingBlocks } : {}),
        tool_calls: [nextToolCall]
      });
      continue;
    }

    if (isToolResultMessage(message)) {
      const toolCallId = getToolCallId(message);
      const pendingToolUse = toolCallId ? pendingToolUses.get(toolCallId) : null;
      if (!toolCallId || !pendingToolUse) {
        droppedOrphanToolResults += 1;
        continue;
      }

      pendingToolUses.delete(toolCallId);
      const isEligibleForCollapse = options?.collapseContext && collapsibleToolResultIds.has(message.id);
      const shouldCompact =
        microcompactEnabled &&
        shouldMicrocompactToolResult(
          message,
          recentToolResultIds,
          options?.toolResultCharBudget ?? DEFAULT_TOOL_RESULT_CHAR_BUDGET
        );

      let content: string;
      if (isEligibleForCollapse) {
        collapsedToolCalls += 1;
        const targetHint = buildTargetHint(pendingToolUse);
        const artifactPath = readArtifactPath(message);
        const preview = truncateText(getTranscriptToolResultText(message), DEFAULT_COLLAPSE_PREVIEW_CHARS);
        const isError =
          message.kind === "error" ||
          Boolean(getTranscriptMessageMetadata(message)?.is_error) ||
          Boolean(getTranscriptMessageMetadata(message)?.recovered);
        const status = isError ? "failed" : "completed";
        const safeHintAttr = targetHint ? `hint="${escapeXmlAttr(targetHint)}" ` : "";
        const artifactAttr = artifactPath ? ` artifact="${escapeXmlAttr(artifactPath)}"` : "";
        content = `<collapsed_tool_call tool="${escapeXmlAttr(pendingToolUse.toolName ?? "tool")}" ${safeHintAttr}status="${status}"${artifactAttr}>${preview}</collapsed_tool_call>`;
      } else if (shouldCompact) {
        compactedToolResults += 1;
        content = compactToolResultContent(message, pendingToolUse, DEFAULT_TOOL_RESULT_PREVIEW_CHARS);
      } else {
        content = getTranscriptToolResultText(message);
      }

      const toolImages =
        options?.includeImages !== false && !isEligibleForCollapse && !shouldCompact
          ? extractToolResultImages(message)
          : undefined;

      normalized.push({
        role: "tool",
        tool_call_id: toolCallId,
        content,
        ...(toolImages ? { images: toolImages } : {})
      });
      continue;
    }

    if (message.role === "assistant") {
      const thinkingBlocks = extractProtocolThinkingBlocks(message);
      const assistantText = sanitizeAssistantTextForDisplay(
        mergeTextWithAttachmentSummary(getTranscriptMessageText(message) || null, message),
        false
      );
      const previous = normalized[normalized.length - 1];
      // 若当前仍有未闭合的 pendingToolUses 且前一条为 assistant(tool_calls)，将穿插的 assistant 文本合并进去，
      // 防止在 assistant(tool_calls) 与后续 tool 响应之间插入孤立 assistant 消息破坏协议配对。
      if (
        pendingToolUses.size > 0 &&
        previous &&
        previous.role === "assistant" &&
        Array.isArray(previous.tool_calls) &&
        previous.tool_calls.length > 0
      ) {
        if (assistantText) {
          previous.content = previous.content ? `${previous.content}\n${assistantText}` : assistantText;
        }
        if (thinkingBlocks?.length) {
          previous.thinking_blocks = [...(previous.thinking_blocks ?? []), ...thinkingBlocks];
        }
        continue;
      }
      normalized.push({
        role: "assistant",
        content: assistantText,
        ...(thinkingBlocks ? { thinking_blocks: thinkingBlocks } : {})
      });
      continue;
    }

    if (message.role === "system") {
      // 压缩落盘的 summary 展示型标记不注入模型对话（正式压缩上下文已由 buildCompactionPrelude 统一注入）
      if (message.kind === "summary") {
        continue;
      }
      normalized.push({
        role: "system",
        content: mergeTextWithAttachmentSummary(getTranscriptMessageText(message), message)
      });
      continue;
    }

    if (message.role === "user") {
      normalized.push({
        role: "user",
        content: processUserMessageContent(message, {
          includeImages: options?.includeImages ?? true,
          isRecentImageTurn: recentImageMessageIds.has(message.id)
        })
      });
    }
  }

  return {
    messages: normalized,
    droppedDuplicateToolUses,
    droppedOrphanToolResults,
    compactedToolResults,
    collapsedToolCalls,
    issues: options?.issues ?? []
  };
}
