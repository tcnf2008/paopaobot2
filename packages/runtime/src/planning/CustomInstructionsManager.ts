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

  private readonly projectCache = new Map<string, { mtimeMs: number; content: string | null }>();

  constructor(options?: CustomInstructionsManagerOptions) {
    this.defaultDir = options?.defaultDir ?? path.join(os.homedir(), ".paopao");
    this.maxChars = options?.maxChars ?? MAX_CUSTOM_INSTRUCTIONS_CHARS;
    this.filePath = path.join(this.defaultDir, GLOBAL_AGENTS_FILENAME);
  }

  private readInstructionFileSafe(filePath: string, label: string, maxChars: number): string | null {
    try {
      if (!fs.existsSync(filePath)) {
        return null;
      }
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        return null;
      }
      const cached = this.projectCache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        return cached.content;
      }
      // 读取前限制最多 2MB 字符，使用按字符切片避免截断 UTF-8 多字节字符
      let rawContent = "";
      if (stat.size > MAX_PREVIEW_FILE_SIZE_BYTES) {
        const streamBuffer = Buffer.alloc(Math.min(stat.size, maxChars * 4));
        const fd = fs.openSync(filePath, "r");
        try {
          const bytesRead = fs.readSync(fd, streamBuffer, 0, streamBuffer.length, 0);
          rawContent = new TextDecoder("utf-8", { fatal: false })
            .decode(streamBuffer.subarray(0, bytesRead))
            .slice(0, maxChars)
            .trim();
        } finally {
          fs.closeSync(fd);
        }
        rawContent = `${rawContent}\n\n[提示：${label} 已超出最大字符限制 (${maxChars})，超出部分已截断]`;
      } else {
        rawContent = fs.readFileSync(filePath, "utf8").trim();
      }
      if (!rawContent || !hasSubstantiveInstructionsContent(rawContent)) {
        this.projectCache.set(filePath, { mtimeMs: stat.mtimeMs, content: null });
        return null;
      }
      if (rawContent.length > maxChars) {
        rawContent = `${rawContent.slice(0, maxChars)}\n\n[提示：${label} 已超出最大字符限制 (${maxChars})，超出部分已截断]`;
      }
      this.projectCache.set(filePath, { mtimeMs: stat.mtimeMs, content: rawContent });
      return rawContent;
    } catch {
      return null;
    }
  }

  /**
   * 按工作区根目录分层加载项目级指令（AGENTS.md / CLAUDE.md / .paopao/AGENTS.md），支持多文件夹去重。
   */
  loadProjectInstructions(workspaceRoots: readonly string[]): string | null {
    const candidateNames = ["AGENTS.md", "CLAUDE.md", path.join(".paopao", "AGENTS.md")];
    const seenPaths = new Set<string>();
    const sections: string[] = [];
    let remainingBudget = 20_000;

    for (const root of workspaceRoots) {
      if (!root || remainingBudget <= 200) {
        continue;
      }
      const resolvedRoot = path.resolve(root);
      for (const relativeName of candidateNames) {
        const fullPath = path.join(resolvedRoot, relativeName);
        if (seenPaths.has(fullPath)) {
          continue;
        }
        seenPaths.add(fullPath);
        const content = this.readInstructionFileSafe(fullPath, fullPath, Math.min(12_000, remainingBudget));
        if (content) {
          sections.push(`## Project Instructions (${relativeName} @ ${path.basename(resolvedRoot)})\n${content}`);
          remainingBudget -= content.length;
        }
      }
    }

    return sections.length > 0 ? sections.join("\n\n") : null;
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
        // 大文件保护：超过 2MB 时按字符预算流式读取，使用 TextDecoder 避免截断多字节 UTF-8 字符
        const fd = fs.openSync(this.filePath, "r");
        try {
          const buffer = Buffer.alloc(this.maxChars * 4);
          const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
          rawContent = new TextDecoder("utf-8", { fatal: false })
            .decode(buffer.subarray(0, bytesRead))
            .slice(0, this.maxChars)
            .trim();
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
