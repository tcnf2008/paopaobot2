import fs from "node:fs";
import path from "node:path";
import type { Browser, Page } from "puppeteer";
import type {
  BrowserInteractableElementSnapshot,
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
    interactables: []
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
    return `${rootPath}::${sessionId}`;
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

  private async collectPageSnapshot(input: {
    page: Page;
    base: BrowserSessionSnapshot;
    action: string | null;
    screenshotPath?: string | null;
    error?: string | null;
  }): Promise<BrowserSessionSnapshot> {
    const pageData = await input.page.evaluate(() => {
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
        textPreview: (document.body?.innerText ?? "").trim().replace(/\s+/g, " ").slice(0, 1200),
        interactables
      };
    });

    const viewport = input.page.viewport() ?? {
      width: input.base.viewport.width,
      height: input.base.viewport.height
    };
    const now = this.nowIso();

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
      textPreview: normalizeWhitespace(pageData.textPreview, 1200),
      interactables: (pageData.interactables as BrowserInteractableElementSnapshot[]).map((element) => ({
        ...element,
        text: normalizeWhitespace(element.text, 140)
      }))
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
      }
    };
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
    await liveSession.page.goto(input.url, {
      waitUntil: "domcontentloaded"
    });
    liveSession.snapshot = await this.collectPageSnapshot({
      page: liveSession.page,
      base: {
        ...liveSession.snapshot,
        openedAt: liveSession.snapshot.openedAt ?? this.nowIso()
      },
      action: `open ${input.url}`
    });
    return this.persistSnapshot(input.rootPath, liveSession.snapshot);
  }

  async inspect(input: {
    rootPath: string;
    workspaceId: string;
    sessionId: string;
  }): Promise<BrowserSessionSnapshot> {
    const liveSession = await this.getOrCreatePage(input);
    if (liveSession.snapshot.url === null) {
      throw new Error("No live browser page is open for this session. Call BrowserOpen first.");
    }
    liveSession.snapshot = await this.collectPageSnapshot({
      page: liveSession.page,
      base: liveSession.snapshot,
      action: "inspect"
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
      action: `${input.action}${input.selector ? ` ${input.selector}` : ""}`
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
      screenshotPath: filePath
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

    await existing.page.close();
    const closedSnapshot = this.persistSnapshot(rootPath, {
      ...existing.snapshot,
      live: false,
      status: existing.snapshot.status === "error" ? "error" : "closed",
      lastUpdatedAt: this.nowIso(),
      lastAction: "close"
    });
    this.liveSessions.delete(sessionKey);
    return closedSnapshot;
  }

  async dispose(): Promise<void> {
    for (const liveSession of this.liveSessions.values()) {
      if (!liveSession.page.isClosed()) {
        await liveSession.page.close();
      }
    }
    this.liveSessions.clear();

    if (this.browserPromise) {
      const browser = await this.browserPromise;
      await browser.close();
      this.browserPromise = null;
    }

    this.puppeteerModulePromise = null;
  }
}
