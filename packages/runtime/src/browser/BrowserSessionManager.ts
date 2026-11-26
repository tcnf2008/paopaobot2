import fs from "node:fs";
import path from "node:path";
import type { Browser, Page } from "puppeteer";
import type {
  BrowserInteractableElementSnapshot,
  BrowserNetworkRequestSnapshot,
  BrowserSessionSnapshot
} from "@paopao/shared";
import type { StorageLayout } from "../persistence/storageLayout.ts";

type BrowserSessionManagerOptions = {
  storageLayout: StorageLayout;
  nowIso?: () => string;
};

type LiveBrowserSession = {
  workspaceId: string;
  page: Page;
  snapshot: BrowserSessionSnapshot;
  networkRequests: BrowserNetworkRequestSnapshot[];
};

type BrowserActionInput = {
  rootPath: string;
  workspaceId: string;
  sessionId: string;
  action: "click" | "type" | "press" | "scroll" | "select" | "wait_for";
  selector?: string;
  value?: string;
  key?: string;
  direction?: "up" | "down";
  amount?: number;
};

const BROWSER_ENV_PATHS = [
  process.env.PAOPAO_BROWSER_EXECUTABLE_PATH,
  process.env.PUPPETEER_EXECUTABLE_PATH,
  process.env.CHROME_PATH
].filter((value): value is string => Boolean(value));

const COMMON_BROWSER_EXECUTABLE_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
  "/snap/bin/chromium",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
];

function normalizeWhitespace(value: string, maxChars = 600): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 3).trimEnd()}...` : normalized;
}

function createEmptySnapshot(input: {
  workspaceId: string;
  sessionId: string;
}): BrowserSessionSnapshot {
  return {
    sessionId: input.sessionId,
    workspaceId: input.workspaceId,
    status: "idle",
    live: false,
    url: null,
    title: null,
    openedAt: null,
    lastUpdatedAt: null,
    lastInspectionAt: null,
    lastAction: null,
    lastError: null,
    lastScreenshotPath: null,
    viewport: {
      width: 1440,
      height: 960
    },
    textPreview: "",
    inspectedSelector: null,
    interactables: [],
    networkRequests: []
  };
}

export function resolveBrowserExecutablePath(): string | null {
  for (const candidate of [...BROWSER_ENV_PATHS, ...COMMON_BROWSER_EXECUTABLE_PATHS]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

export class BrowserSessionManager {
  private readonly nowIso: () => string;

  private readonly liveSessions = new Map<string, LiveBrowserSession>();

  private puppeteerModulePromise: Promise<typeof import("puppeteer")> | null = null;

  private browserPromise: Promise<Browser> | null = null;

  constructor(private readonly options: BrowserSessionManagerOptions) {
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  private getSessionKey(rootPath: string, sessionId: string): string {
    return `${this.options.storageLayout.resolveWorkspaceId(rootPath)}::${sessionId}`;
  }

  private getSnapshotPath(rootPath: string, sessionId: string): string {
    return this.options.storageLayout.getSessionBrowserStatePath(rootPath, sessionId);
  }

  private persistSnapshot(rootPath: string, snapshot: BrowserSessionSnapshot): BrowserSessionSnapshot {
    const snapshotPath = this.getSnapshotPath(rootPath, snapshot.sessionId);
    this.options.storageLayout.ensureDir(snapshotPath);
    fs.writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2));
    return snapshot;
  }

  readSession(rootPath: string, workspaceId: string, sessionId: string): BrowserSessionSnapshot | null {
    const live = this.liveSessions.get(this.getSessionKey(rootPath, sessionId));
    if (live) {
      return live.snapshot;
    }

    const snapshotPath = this.getSnapshotPath(rootPath, sessionId);
    if (!fs.existsSync(snapshotPath)) {
      return null;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(snapshotPath, "utf8")) as BrowserSessionSnapshot;
      return {
        ...createEmptySnapshot({ workspaceId, sessionId }),
        ...parsed,
        live: false
      };
    } catch {
      return null;
    }
  }

  private async getPuppeteerModule(): Promise<typeof import("puppeteer")> {
    if (!this.puppeteerModulePromise) {
      this.puppeteerModulePromise = import("puppeteer");
    }

    return await this.puppeteerModulePromise;
  }

  private async getBrowser(): Promise<Browser> {
    if (!this.browserPromise) {
      const executablePath = resolveBrowserExecutablePath();
      const { default: puppeteer } = await this.getPuppeteerModule();
      this.browserPromise = puppeteer.launch({
        headless: true,
        executablePath: executablePath ?? undefined,
        defaultViewport: {
          width: 1440,
          height: 960
        },
        args: process.platform === "linux" ? ["--no-sandbox", "--disable-setuid-sandbox"] : []
      });
    }

    return await this.browserPromise;
  }

  private setupNetworkTracking(liveSession: LiveBrowserSession, page: Page): void {
    page.on("response", async (response) => {
      try {
        const url = response.url();
        if (!url || url.startsWith("data:") || url.startsWith("blob:")) {
          return;
        }

        const request = response.request();
        const resourceType = request.resourceType();

        // 排除静态资产（脚本、样式、图片、字体、媒体等），避免队列被 JS bundle 冲刷
        if (
          resourceType === "script" ||
          resourceType === "stylesheet" ||
          resourceType === "image" ||
          resourceType === "font" ||
          resourceType === "media"
        ) {
          return;
        }

        const contentType = response.headers()["content-type"] ?? null;

        const isApiLike =
          resourceType === "xhr" ||
          resourceType === "fetch" ||
          Boolean(contentType && /json|xml/i.test(contentType));

        if (!isApiLike && resourceType !== "document") {
          return;
        }

        let bodyPreview: string | null = null;
        const isTextualOrJson = Boolean(contentType && /json|xml|text/i.test(contentType));
        const status = response.status();
        // 允许捕获 2xx、3xx、4xx、5xx 错误响应的 bodyPreview（排查 API 报错至关重要），排除 204 No Content
        if (isTextualOrJson && status >= 200 && status < 600 && status !== 204) {
          try {
            const contentLength = parseInt(response.headers()["content-length"] ?? "0", 10);
            if (!contentLength || contentLength <= 500_000) {
              const text = await response.text();
              if (text) {
                const trimmed = text.trim();
                bodyPreview = trimmed.length > 2000 ? `${trimmed.slice(0, 1997)}...` : trimmed;
              }
            }
          } catch {
            // 某些响应可能因重定向、流式或页面已被销毁而无法读取 text，静默忽略
          }
        }

        const item: BrowserNetworkRequestSnapshot = {
          id: `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          url,
          method: request.method(),
          status: response.status(),
          resourceType,
          contentType,
          timestamp: this.nowIso(),
          bodyPreview
        };

        liveSession.networkRequests.push(item);
        if (liveSession.networkRequests.length > 60) {
          liveSession.networkRequests.shift();
        }
      } catch {
        // 静默保护
      }
    });
  }

  private async collectPageSnapshot(input: {
    page: Page;
    base: BrowserSessionSnapshot;
    action: string | null;
    selector?: string | null;
    maxChars?: number;
    screenshotPath?: string | null;
    error?: string | null;
    networkRequests?: BrowserNetworkRequestSnapshot[];
  }): Promise<BrowserSessionSnapshot> {
    const maxChars = typeof input.maxChars === "number" && input.maxChars > 0 ? input.maxChars : 4000;
    const pageData = await input.page.evaluate(
      (targetSelector, maxCharacters) => {
        let selectedElement: Element | null = null;
        let selectorNotFound = false;
        let selectorSyntaxError: string | null = null;
        let actualInspectedSelector: string | null = null;

        if (targetSelector && typeof targetSelector === "string") {
          try {
            selectedElement = document.querySelector(targetSelector);
            if (!selectedElement) {
              selectorNotFound = true;
            } else {
              actualInspectedSelector = targetSelector;
            }
          } catch (err) {
            selectorSyntaxError = err instanceof Error ? err.message : String(err);
            selectorNotFound = true;
          }
        }

        // 智能正文识别（未显式指定 selector 且没有语法错误与 NotFound 时）
        if (!selectedElement && !selectorNotFound && !selectorSyntaxError) {
          const mainCandidates = [
            "article",
            "main",
            "[role='main']",
            "#main-content",
            "#content",
            ".content",
            ".markdown-body",
            ".doc-content",
            ".api-content",
            ".document"
          ];
          for (const cand of mainCandidates) {
            try {
              const el = document.querySelector(cand) as HTMLElement | null;
              if (el && (el.innerText || "").trim().length > 100) {
                selectedElement = el;
                actualInspectedSelector = cand;
                break;
              }
            } catch {
              // 忽略
            }
          }
        }

        let textPreview = "";
        if (selectorSyntaxError) {
          textPreview = `[Invalid CSS selector "${targetSelector}": ${selectorSyntaxError}. Available fallback candidates: main, article, #content]`;
        } else if (selectorNotFound) {
          textPreview = `[Selector "${targetSelector}" not found on page. Available candidates: main, article, #content]`;
        } else {
          const sourceEl = (selectedElement as HTMLElement | null) ?? document.body;
          const rawText = (sourceEl?.innerText ?? "").trim().replace(/\s+/g, " ");
          textPreview = rawText.length > maxCharacters ? `${rawText.slice(0, maxCharacters - 3)}...` : rawText;
        }

        const interactables = Array.from(
          document.querySelectorAll("a, button, input, textarea, select, [role='button'], [role='link']")
        )
          .slice(0, 40)
          .map((element) => {
            const htmlElement = element as HTMLElement;
            const selector = (() => {
              if (htmlElement.id) {
                return `#${CSS.escape(htmlElement.id)}`;
              }

              const segments: string[] = [];
              let current: Element | null = element;
              while (current && current.nodeType === Node.ELEMENT_NODE && segments.length < 5) {
                const tagName = current.tagName.toLowerCase();
                const parent: Element | null = current.parentElement;
                if (!parent) {
                  segments.unshift(tagName);
                  break;
                }

                const siblings = Array.from(parent.children).filter(
                  (candidate: Element) => candidate.tagName === current?.tagName
                );
                const index = siblings.indexOf(current) + 1;
                segments.unshift(`${tagName}:nth-of-type(${Math.max(index, 1)})`);
                current = parent;
              }

              return segments.join(" > ");
            })();

            return {
              selector,
              tagName: element.tagName.toLowerCase(),
              role: htmlElement.getAttribute("role"),
              type:
                element instanceof HTMLInputElement ||
                element instanceof HTMLButtonElement ||
                element instanceof HTMLSelectElement
                  ? (element.getAttribute("type") ?? null)
                  : null,
              text: (htmlElement.innerText || htmlElement.getAttribute("aria-label") || "").trim(),
              href: element instanceof HTMLAnchorElement ? element.href : null,
              disabled:
                element instanceof HTMLButtonElement ||
                element instanceof HTMLInputElement ||
                element instanceof HTMLSelectElement ||
                element instanceof HTMLTextAreaElement
                  ? element.disabled
                  : htmlElement.getAttribute("aria-disabled") === "true"
            };
          })
          .filter((element) => element.selector);

        return {
          title: document.title || null,
          url: location.href,
          textPreview,
          inspectedSelector: actualInspectedSelector,
          interactables
        };
      },
      input.selector ?? null,
      maxChars
    );

    const viewport = input.page.viewport() ?? {
      width: input.base.viewport.width,
      height: input.base.viewport.height
    };
    const now = this.nowIso();
    const currentNetworkRequests = input.networkRequests ?? input.base.networkRequests ?? [];

    return {
      ...input.base,
      status: input.error ? "error" : "open",
      live: true,
      url: pageData.url,
      title: pageData.title,
      lastUpdatedAt: now,
      lastInspectionAt: now,
      lastAction: input.action,
      lastError: input.error ?? null,
      lastScreenshotPath: input.screenshotPath ?? input.base.lastScreenshotPath,
      viewport: {
        width: viewport.width,
        height: viewport.height
      },
      textPreview: normalizeWhitespace(pageData.textPreview, maxChars),
      inspectedSelector: pageData.inspectedSelector ?? null,
      interactables: (pageData.interactables as BrowserInteractableElementSnapshot[]).map((element) => ({
        ...element,
        text: normalizeWhitespace(element.text, 140)
      })),
      networkRequests: [...currentNetworkRequests]
    };
  }

  private async getOrCreatePage(input: {
    rootPath: string;
    workspaceId: string;
    sessionId: string;
  }): Promise<LiveBrowserSession> {
    const sessionKey = this.getSessionKey(input.rootPath, input.sessionId);
    const existing = this.liveSessions.get(sessionKey);
    if (existing && !existing.page.isClosed()) {
      return existing;
    }

    const browser = await this.getBrowser();
    const page = await browser.newPage();
    const persisted = this.readSession(input.rootPath, input.workspaceId, input.sessionId);
    const base = persisted ?? createEmptySnapshot({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId
    });

    const liveSession: LiveBrowserSession = {
      workspaceId: input.workspaceId,
      page,
      snapshot: {
        ...base,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        status: "open",
        live: true,
        openedAt: base.openedAt ?? this.nowIso()
      },
      networkRequests: base.networkRequests ? [...base.networkRequests] : []
    };
    this.setupNetworkTracking(liveSession, page);
    this.liveSessions.set(sessionKey, liveSession);
    return liveSession;
  }

  async open(input: {
    rootPath: string;
    workspaceId: string;
    sessionId: string;
    url: string;
  }): Promise<BrowserSessionSnapshot> {
    const liveSession = await this.getOrCreatePage(input);
    liveSession.networkRequests = [];
    await liveSession.page.goto(input.url, {
      waitUntil: "domcontentloaded"
    });
    liveSession.snapshot = await this.collectPageSnapshot({
      page: liveSession.page,
      base: {
        ...liveSession.snapshot,
        openedAt: liveSession.snapshot.openedAt ?? this.nowIso()
      },
      action: `open ${input.url}`,
      networkRequests: liveSession.networkRequests
    });
    return this.persistSnapshot(input.rootPath, liveSession.snapshot);
  }

  async inspect(input: {
    rootPath: string;
    workspaceId: string;
    sessionId: string;
    selector?: string;
    maxChars?: number;
  }): Promise<BrowserSessionSnapshot> {
    const liveSession = await this.getOrCreatePage(input);
    if (liveSession.snapshot.url === null) {
      throw new Error("No live browser page is open for this session. Call BrowserOpen first.");
    }
    liveSession.snapshot = await this.collectPageSnapshot({
      page: liveSession.page,
      base: liveSession.snapshot,
      action: input.selector ? `inspect ${input.selector}` : "inspect",
      selector: input.selector,
      maxChars: input.maxChars,
      networkRequests: liveSession.networkRequests
    });
    return this.persistSnapshot(input.rootPath, liveSession.snapshot);
  }

  async act(input: BrowserActionInput): Promise<BrowserSessionSnapshot> {
    const liveSession = await this.getOrCreatePage(input);
    if (liveSession.snapshot.url === null) {
      throw new Error("No live browser page is open for this session. Call BrowserOpen first.");
    }

    switch (input.action) {
      case "click":
        if (!input.selector) {
          throw new Error("selector is required for click.");
        }
        await liveSession.page.click(input.selector);
        break;
      case "type":
        if (!input.selector) {
          throw new Error("selector is required for type.");
        }
        await liveSession.page.click(input.selector, { clickCount: 3 });
        await liveSession.page.type(input.selector, input.value ?? "");
        break;
      case "press":
        await liveSession.page.keyboard.press((input.key ?? "Enter") as Parameters<Page["keyboard"]["press"]>[0]);
        break;
      case "scroll":
        await liveSession.page.evaluate((direction, amount) => {
          window.scrollBy({
            top: direction === "up" ? -1 * amount : amount,
            behavior: "instant"
          });
        }, input.direction ?? "down", input.amount ?? 640);
        break;
      case "select":
        if (!input.selector) {
          throw new Error("selector is required for select.");
        }
        if (input.value === undefined) {
          throw new Error("value is required for select.");
        }
        await liveSession.page.select(input.selector, input.value);
        break;
      case "wait_for":
        if (!input.selector) {
          throw new Error("selector is required for wait_for.");
        }
        await liveSession.page.waitForSelector(input.selector, {
          timeout: 10_000
        });
        break;
      default:
        throw new Error(`Unsupported browser action: ${input.action}`);
    }

    liveSession.snapshot = await this.collectPageSnapshot({
      page: liveSession.page,
      base: liveSession.snapshot,
      action: `${input.action}${input.selector ? ` ${input.selector}` : ""}`,
      networkRequests: liveSession.networkRequests
    });
    return this.persistSnapshot(input.rootPath, liveSession.snapshot);
  }

  async screenshot(input: {
    rootPath: string;
    workspaceId: string;
    sessionId: string;
  }): Promise<BrowserSessionSnapshot> {
    const liveSession = await this.getOrCreatePage(input);
    if (liveSession.snapshot.url === null) {
      throw new Error("No live browser page is open for this session. Call BrowserOpen first.");
    }

    const screenshotDir = this.options.storageLayout.getSessionBrowserScreenshotsDir(
      input.rootPath,
      input.sessionId
    );
    fs.mkdirSync(screenshotDir, { recursive: true });
    const filePath = path.join(
      screenshotDir,
      `browser-${Date.now()}.png`
    );
    await liveSession.page.screenshot({
      path: filePath,
      fullPage: true
    });

    liveSession.snapshot = await this.collectPageSnapshot({
      page: liveSession.page,
      base: liveSession.snapshot,
      action: "screenshot",
      screenshotPath: filePath,
      networkRequests: liveSession.networkRequests
    });
    return this.persistSnapshot(input.rootPath, liveSession.snapshot);
  }

  async close(rootPath: string, workspaceId: string, sessionId: string): Promise<BrowserSessionSnapshot | null> {
    const sessionKey = this.getSessionKey(rootPath, sessionId);
    const existing = this.liveSessions.get(sessionKey);
    if (!existing) {
      const snapshot = this.readSession(rootPath, workspaceId, sessionId);
      if (!snapshot) {
        return null;
      }
      const closed = this.persistSnapshot(rootPath, {
        ...snapshot,
        live: false,
        status: snapshot.status === "error" ? "error" : "closed",
        lastUpdatedAt: this.nowIso(),
        lastAction: "close"
      });
      return closed;
    }

    try {
      if (!existing.page.isClosed()) {
        await existing.page.close();
      }
    } finally {
      this.liveSessions.delete(sessionKey);
    }

    const closedSnapshot = this.persistSnapshot(rootPath, {
      ...existing.snapshot,
      live: false,
      status: existing.snapshot.status === "error" ? "error" : "closed",
      lastUpdatedAt: this.nowIso(),
      lastAction: "close"
    });
    return closedSnapshot;
  }

  async dispose(): Promise<void> {
    for (const liveSession of this.liveSessions.values()) {
      try {
        if (!liveSession.page.isClosed()) {
          await liveSession.page.close();
        }
      } catch {
        // 静默保护
      }
    }
    this.liveSessions.clear();

    if (this.browserPromise) {
      try {
        const browser = await this.browserPromise;
        await browser.close();
      } catch {
        // 静默保护
      }
      this.browserPromise = null;
    }

    this.puppeteerModulePromise = null;
  }
}
