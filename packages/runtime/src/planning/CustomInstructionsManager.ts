import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CustomInstructionsPreviewSnapshot } from "@paopao/shared";

export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 30_000;
export const MAX_PREVIEW_CONTENT_CHARS = 5_000;
const MAX_PREVIEW_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2MB
export const GLOBAL_AGENTS_FILENAME = "AGENTS.md";

export const DEFAULT_INSTRUCTIONS_TEMPLATE = `# 全局指令 (Global Instructions)
# 此文件为 PaoPao Agent 的全局指导原则（~/.paopao/AGENTS.md），所有会话与工作区都将遵循此处的约定。
# 如需配置，直接在此编写您的通用开发规范、技术偏好或架构准则；若清空此文件则不注入任何额外指令。
`;

export type CustomInstructionsManagerOptions = {
  defaultDir?: string;
  maxChars?: number;
};

/**
 * 判断文本是否包含实质性指令内容（过滤纯空白和初始模板）
 */
export function hasSubstantiveInstructionsContent(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed === DEFAULT_INSTRUCTIONS_TEMPLATE.trim()) {
    return false;
  }
  return true;
}

export class CustomInstructionsManager {
  private readonly defaultDir: string;
  private readonly maxChars: number;
  private readonly filePath: string;

  private hasCachedEntry: boolean = false;
  private cachedMtimeMs: number = -1;
  private cachedContent: string | null = null;

  constructor(options?: CustomInstructionsManagerOptions) {
    this.defaultDir = options?.defaultDir ?? path.join(os.homedir(), ".paopao");
    this.maxChars = options?.maxChars ?? MAX_CUSTOM_INSTRUCTIONS_CHARS;
    this.filePath = path.join(this.defaultDir, GLOBAL_AGENTS_FILENAME);
  }

  /**
   * 获取全局指令文件的绝对路径 (~/.paopao/AGENTS.md)
   */
  getEffectivePath(): string {
    return this.filePath;
  }

  /**
   * 确保全局指令文件存在。若不存在，自动创建带有初始说明的模板。
   * 返回实际绝对路径。
   */
  ensureInstructionsFile(): string {
    try {
      if (!fs.existsSync(this.filePath)) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.writeFileSync(this.filePath, DEFAULT_INSTRUCTIONS_TEMPLATE, "utf8");
      }
    } catch {
      // 容错处理：无法创建文件时不抛出致命异常
    }
    return this.filePath;
  }

  /**
   * 读取自定义指令内容，具备 mtime 缓存与截断保护。
   * - 文件不存在或读取异常时返回 null
   * - 纯模板或空白内容返回 null，避免对未配置指令的用户注入无意义 prompt
   * - 超过 2MB 大文件采用前置流式截断读取，避免 OOM
   */
  loadInstructions(): string | null {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.invalidateCache();
        return null;
      }

      const stat = fs.statSync(this.filePath);
      if (!stat.isFile()) {
        this.invalidateCache();
        return null;
      }

      // 只要 mtime 匹配即视为命中内存缓存（即使内容为 null）
      if (this.hasCachedEntry && this.cachedMtimeMs === stat.mtimeMs) {
        return this.cachedContent;
      }

      let rawContent: string;
      if (stat.size > MAX_PREVIEW_FILE_SIZE_BYTES) {
        // 大文件保护：超过 2MB 时，只读取前 maxChars 字节，避免大文件读入导致内存暴增
        const fd = fs.openSync(this.filePath, "r");
        try {
          const buffer = Buffer.alloc(this.maxChars);
          const bytesRead = fs.readSync(fd, buffer, 0, this.maxChars, 0);
          rawContent = buffer.toString("utf8", 0, bytesRead).trim();
        } finally {
          fs.closeSync(fd);
        }
        rawContent = `${rawContent}\n\n[提示：全局自定义指令 (~/.paopao/AGENTS.md) 已超出最大字符限制 (${this.maxChars})，超出部分已截断]`;
      } else {
        rawContent = fs.readFileSync(this.filePath, "utf8").trim();
      }

      if (!rawContent || !hasSubstantiveInstructionsContent(rawContent)) {
        this.updateCache(stat.mtimeMs, null);
        return null;
      }

      if (rawContent.length > this.maxChars) {
        rawContent = `${rawContent.slice(0, this.maxChars)}\n\n[提示：全局自定义指令 (~/.paopao/AGENTS.md) 已超出最大字符限制 (${this.maxChars})，超出部分已截断]`;
      }

      this.updateCache(stat.mtimeMs, rawContent);
      return rawContent;
    } catch {
      this.invalidateCache();
      return null;
    }
  }

  /**
   * 获取自定义指令预览信息（用于 UI 展示与状态检测）。
   * 包含大文件防御与预览内容截断保护。
   */
  getPreview(): CustomInstructionsPreviewSnapshot {
    try {
      if (!fs.existsSync(this.filePath)) {
        return {
          content: "",
          effectivePath: this.filePath,
          exists: false,
          characterCount: 0
        };
      }

      const stat = fs.statSync(this.filePath);
      if (!stat.isFile()) {
        return {
          content: "",
          effectivePath: this.filePath,
          exists: false,
          characterCount: 0
        };
      }

      // 大文件防御：超过 2MB 时不完整读取全部文本
      if (stat.size > MAX_PREVIEW_FILE_SIZE_BYTES) {
        const fd = fs.openSync(this.filePath, "r");
        let partial: string;
        try {
          const buffer = Buffer.alloc(MAX_PREVIEW_CONTENT_CHARS);
          const bytesRead = fs.readSync(fd, buffer, 0, MAX_PREVIEW_CONTENT_CHARS, 0);
          partial = buffer.toString("utf8", 0, bytesRead);
        } finally {
          fs.closeSync(fd);
        }

        const truncatedContent = `${partial}\n\n... [文件体积过大 (${Math.round(stat.size / 1024)} KB)，预览已截断，请在外部编辑器中查看]`;

        return {
          content: truncatedContent,
          effectivePath: this.filePath,
          exists: true,
          characterCount: stat.size
        };
      }

      const fullContent = fs.readFileSync(this.filePath, "utf8");
      const totalChars = fullContent.length;

      let previewContent = fullContent;
      if (totalChars > MAX_PREVIEW_CONTENT_CHARS) {
        previewContent = `${fullContent.slice(0, MAX_PREVIEW_CONTENT_CHARS)}\n\n... [预览已截断，完整内容请在外部编辑器中查看]`;
      }

      return {
        content: previewContent,
        effectivePath: this.filePath,
        exists: true,
        characterCount: totalChars
      };
    } catch {
      return {
        content: "",
        effectivePath: this.filePath,
        exists: false,
        characterCount: 0
      };
    }
  }

  private updateCache(mtimeMs: number, content: string | null): void {
    this.hasCachedEntry = true;
    this.cachedMtimeMs = mtimeMs;
    this.cachedContent = content;
  }

  private invalidateCache(): void {
    this.hasCachedEntry = false;
    this.cachedMtimeMs = -1;
    this.cachedContent = null;
  }
}
