import fs from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "puppeteer";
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
  browserContext: BrowserContext;
  page: Page;
  snapshot: BrowserSessionSnapshot;
  networkRequests: BrowserNetworkRequestSnapshot[];
  refToSelectorMap: Map<string, string>;
  lastDialogMessage: string | null;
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

  private readonly inFlightPageCreation = new Map<string, Promise<LiveBrowserSession>>();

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

        // 避免在 page.evaluate 内使用命名函数赋值（esbuild keepNames 会注入浏览器中不存在的 __name）
        const interactableSelector =
          "a, button, input, textarea, select, [role='button'], [role='link'], [role='checkbox'], [role='switch'], [role='menuitem'], [role='tab'], [contenteditable='true']";
        const rootsToScan: Array<Document | ShadowRoot> = [document];
        const rawCandidates: Element[] = [];
        for (let rIdx = 0; rIdx < rootsToScan.length; rIdx += 1) {
          const root = rootsToScan[rIdx];
          rawCandidates.push(...Array.from(root.querySelectorAll(interactableSelector)));
          const allNodes = root.querySelectorAll("*");
          for (const node of Array.from(allNodes)) {
            if (node.shadowRoot) {
              rootsToScan.push(node.shadowRoot);
            }
            if (node.tagName === "IFRAME") {
              try {
                const doc = (node as HTMLIFrameElement).contentDocument;
                if (doc) {
                  rootsToScan.push(doc);
                }
              } catch {
                // 跨域 iframe 跳过
              }
            }
          }
        }

        const uniqueCandidates = Array.from(new Set(rawCandidates));
        const visibleCandidates = uniqueCandidates.filter((element) => {
          const htmlElement = element as HTMLElement;
          const style = window.getComputedStyle(htmlElement);
          if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
            return false;
          }
          const rect = htmlElement.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });

        const viewportHeight = window.innerHeight || 960;
        const viewportWidth = window.innerWidth || 1440;

        visibleCandidates.sort((a, b) => {
          const ar = a.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          const aIn = ar.bottom > 0 && ar.right > 0 && ar.top < viewportHeight && ar.left < viewportWidth ? 0 : 1;
          const bIn = br.bottom > 0 && br.right > 0 && br.top < viewportHeight && br.left < viewportWidth ? 0 : 1;
          return aIn - bIn;
        });

        for (const stale of Array.from(document.querySelectorAll("[data-paopao-ref]"))) {
          stale.removeAttribute("data-paopao-ref");
        }

        const paopaoRefs = new Map<string, Element>();
        (window as unknown as { __paopaoRefs?: Map<string, Element> }).__paopaoRefs = paopaoRefs;

        const interactables = visibleCandidates
          .slice(0, 60)
          .map((element, idx) => {
            const htmlElement = element as HTMLElement;
            const refKey = `e${idx + 1}`;
            const ref = `@${refKey}`;
            paopaoRefs.set(refKey, element);
            const inMainDocument = element.ownerDocument === document;
            if (inMainDocument) {
              htmlElement.setAttribute("data-paopao-ref", refKey);
            }
            const selector = (() => {
              if (htmlElement.id) {
                return `#${CSS.escape(htmlElement.id)}`;
              }
              if (inMainDocument) {
                return `[data-paopao-ref="${refKey}"]`;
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

            const placeholder =
              element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
                ? element.placeholder || null
                : htmlElement.getAttribute("placeholder");
            const value =
              element instanceof HTMLInputElement ||
              element instanceof HTMLTextAreaElement ||
              element instanceof HTMLSelectElement
                ? element.type === "password"
                  ? "***"
                  : element.value || null
                : null;
            const checked =
              element instanceof HTMLInputElement &&
              (element.type === "checkbox" || element.type === "radio")
                ? element.checked
                : htmlElement.hasAttribute("aria-checked")
                  ? htmlElement.getAttribute("aria-checked") === "true"
                  : null;

            return {
              ref,
              selector,
              tagName: element.tagName.toLowerCase(),
              role: htmlElement.getAttribute("role"),
              type:
                element instanceof HTMLInputElement ||
                element instanceof HTMLButtonElement ||
                element instanceof HTMLSelectElement
                  ? (element.getAttribute("type") ?? null)
                  : null,
              text: (
                htmlElement.innerText ||
                htmlElement.getAttribute("aria-label") ||
                htmlElement.getAttribute("title") ||
                ""
              ).trim(),
              placeholder,
              value,
              checked,
              inViewport: (() => {
                const rect = element.getBoundingClientRect();
                return (
                  rect.bottom > 0 &&
                  rect.right > 0 &&
                  rect.top < viewportHeight &&
                  rect.left < viewportWidth
                );
              })(),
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

    const inFlight = this.inFlightPageCreation.get(sessionKey);
    if (inFlight) {
      return inFlight;
    }

    const createTask = (async () => {
      let browserContext: BrowserContext;
      let page: Page;
      if (existing) {
        try {
          browserContext = existing.browserContext;
          page = await browserContext.newPage();
        } catch {
          await existing.browserContext.close().catch(() => {});
          const browser = await this.getBrowser();
          browserContext = await browser.createBrowserContext();
          page = await browserContext.newPage();
        }
      } else {
        const browser = await this.getBrowser();
        browserContext = await browser.createBrowserContext();
        page = await browserContext.newPage();
      }

      const persisted = this.readSession(input.rootPath, input.workspaceId, input.sessionId);
      const base = persisted ?? createEmptySnapshot({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId
      });

      const liveSession: LiveBrowserSession = {
        workspaceId: input.workspaceId,
        browserContext,
        page,
        snapshot: {
          ...base,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          status: "open",
          live: true,
          openedAt: base.openedAt ?? this.nowIso()
        },
        networkRequests: base.networkRequests ? [...base.networkRequests] : [],
        refToSelectorMap: new Map(),
        lastDialogMessage: null
      };

      const bindPageListeners = (targetPage: Page) => {
        this.setupNetworkTracking(liveSession, targetPage);
        targetPage.on("dialog", async (dialog) => {
          liveSession.lastDialogMessage = `[Dialog ${dialog.type()}]: ${dialog.message()}`;
          try {
            await dialog.dismiss();
          } catch {
            // ignore
          }
        });
      };
      bindPageListeners(page);

      if (!existing) {
        browserContext.on("targetcreated", async (target) => {
          if (target.type() !== "page") {
            return;
          }
          try {
            const newPage = await target.page();
            if (newPage && newPage !== liveSession.page) {
              liveSession.page = newPage;
              bindPageListeners(newPage);
            }
          } catch {
            // ignore
          }
        });
      }

      this.liveSessions.set(sessionKey, liveSession);
      return liveSession;
    })();

    this.inFlightPageCreation.set(sessionKey, createTask);
    try {
      return await createTask;
    } finally {
      this.inFlightPageCreation.delete(sessionKey);
    }
  }

  private ensureNavigatedPage(liveSession: LiveBrowserSession): void {
    if (liveSession.snapshot.url === null) {
      throw new Error("No live browser page is open for this session. Call BrowserOpen first.");
    }
    if (liveSession.page.url() === "about:blank" && liveSession.snapshot.url !== "about:blank") {
      throw new Error(
        `Browser session was restored on an empty tab (previous URL: ${liveSession.snapshot.url}). Call BrowserOpen to reopen the URL.`
      );
    }
  }

  private syncRefMap(liveSession: LiveBrowserSession, snapshot: BrowserSessionSnapshot): void {
    liveSession.refToSelectorMap.clear();
    for (const item of snapshot.interactables) {
      if (item.ref && item.selector) {
        liveSession.refToSelectorMap.set(item.ref.toLowerCase(), item.selector);
      }
    }
  }

  private resolveTargetSelector(liveSession: LiveBrowserSession, selector: string): string {
    const trimmed = selector.trim();
    if (/^@?e\d+$/i.test(trimmed)) {
      const key = trimmed.startsWith("@") ? trimmed.toLowerCase() : `@${trimmed.toLowerCase()}`;
      const mapped = liveSession.refToSelectorMap.get(key);
      if (!mapped) {
        throw new Error(
          `Unknown element ref "${selector}". Run BrowserInspect first to get current @eN element refs.`
        );
      }
      return mapped;
    }
    return trimmed;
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
    this.syncRefMap(liveSession, liveSession.snapshot);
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
    this.ensureNavigatedPage(liveSession);
    const resolvedSelector = input.selector
      ? this.resolveTargetSelector(liveSession, input.selector)
      : undefined;
    liveSession.snapshot = await this.collectPageSnapshot({
      page: liveSession.page,
      base: liveSession.snapshot,
      action: input.selector ? `inspect ${input.selector}` : "inspect",
      selector: resolvedSelector,
      maxChars: input.maxChars,
      networkRequests: liveSession.networkRequests
    });
    this.syncRefMap(liveSession, liveSession.snapshot);
    return this.persistSnapshot(input.rootPath, liveSession.snapshot);
  }

  async act(input: BrowserActionInput): Promise<BrowserSessionSnapshot> {
    const liveSession = await this.getOrCreatePage(input);
    this.ensureNavigatedPage(liveSession);

    const resolveRequiredRefOrSelector = async () => {
      if (!input.selector) {
        throw new Error(`selector (or @ref) is required for ${input.action}.`);
      }
      const trimmed = input.selector.trim();
      if (/^@?e\d+$/i.test(trimmed)) {
        const refKey = trimmed.startsWith("@") ? trimmed.slice(1).toLowerCase() : trimmed.toLowerCase();
        const handle = await liveSession.page.evaluateHandle((key) => {
          const map = (window as unknown as { __paopaoRefs?: Map<string, Element> }).__paopaoRefs;
          return map?.get(key) ?? null;
        }, refKey);
        const elementHandle = handle.asElement() as import("puppeteer").ElementHandle<Element> | null;
        if (elementHandle) {
          return { elementHandle, selector: null as string | null };
        }
        await handle.dispose();
      }
      return {
        elementHandle: null as import("puppeteer").ElementHandle<Element> | null,
        selector: this.resolveTargetSelector(liveSession, trimmed)
      };
    };

    switch (input.action) {
      case "click": {
        const target = await resolveRequiredRefOrSelector();
        try {
          await Promise.all([
            liveSession.page
              .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 1_200 })
              .catch(() => {}),
            target.elementHandle
              ? target.elementHandle.click()
              : liveSession.page.click(target.selector!)
          ]);
        } finally {
          await target.elementHandle?.dispose();
        }
        break;
      }
      case "type": {
        const target = await resolveRequiredRefOrSelector();
        try {
          if (target.elementHandle) {
            await target.elementHandle.click();
          } else {
            await liveSession.page.click(target.selector!);
          }
          const modifier = process.platform === "darwin" ? "Meta" : "Control";
          await liveSession.page.keyboard.down(modifier);
          await liveSession.page.keyboard.press("KeyA");
          await liveSession.page.keyboard.up(modifier);
          await liveSession.page.keyboard.press("Backspace");
          if (target.elementHandle) {
            await target.elementHandle.type(input.value ?? "");
          } else {
            await liveSession.page.type(target.selector!, input.value ?? "");
          }
        } finally {
          await target.elementHandle?.dispose();
        }
        break;
      }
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
      case "select": {
        const target = await resolveRequiredRefOrSelector();
        try {
          if (input.value === undefined) {
            throw new Error("value is required for select.");
          }
          if (target.elementHandle) {
            await target.elementHandle.select(input.value);
          } else {
            await liveSession.page.select(target.selector!, input.value);
          }
        } finally {
          await target.elementHandle?.dispose();
        }
        break;
      }
      case "wait_for": {
        const target = await resolveRequiredRefOrSelector();
        try {
          if (target.selector) {
            await liveSession.page.waitForSelector(target.selector, {
              timeout: 10_000
            });
          }
        } finally {
          await target.elementHandle?.dispose();
        }
        break;
      }
      default:
        throw new Error(`Unsupported browser action: ${input.action}`);
    }

    liveSession.snapshot = await this.collectPageSnapshot({
      page: liveSession.page,
      base: liveSession.snapshot,
      action: `${input.action}${input.selector ? ` ${input.selector}` : ""}${liveSession.lastDialogMessage ? ` (${liveSession.lastDialogMessage})` : ""}`,
      networkRequests: liveSession.networkRequests
    });
    liveSession.lastDialogMessage = null;
    this.syncRefMap(liveSession, liveSession.snapshot);
    return this.persistSnapshot(input.rootPath, liveSession.snapshot);
  }

  async screenshot(input: {
    rootPath: string;
    workspaceId: string;
    sessionId: string;
  }): Promise<BrowserSessionSnapshot> {
    const liveSession = await this.getOrCreatePage(input);
    this.ensureNavigatedPage(liveSession);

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
      await existing.browserContext.close();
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
        await liveSession.browserContext.close();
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
