import { resolveBrowserExecutablePath } from "../../../browser/BrowserSessionManager.ts";
import { assertSafePublicHttpUrl } from "../../../security/PermissionPolicyEngine.ts";
import type { RawWebPage, WebFetchProvider } from "../types.ts";

const DEFAULT_TIMEOUT_MS = 20_000;

export class PlaywrightWebFetchProvider implements WebFetchProvider {
  readonly name = "playwright_readability";

  async fetch(input: {
    url: string;
    signal?: AbortSignal;
  }): Promise<RawWebPage> {
    const url = assertSafePublicHttpUrl(input.url);

    const { chromium } = await import("playwright-core");
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? resolveBrowserExecutablePath();
    if (!executablePath) {
      throw new Error(
        "Playwright fallback requires a Chromium/Chrome executable. Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH if auto-detection fails."
      );
    }
    const browser = await chromium.launch({
      headless: true,
      executablePath,
      args: process.platform === "linux" ? ["--no-sandbox", "--disable-setuid-sandbox"] : []
    });

    try {
      const context = await browser.newContext({
        ignoreHTTPSErrors: true,
        userAgent: "PaoPaoBot/0.1 (+https://local.paopao)"
      });
      const page = await context.newPage();
      const timeout = input.signal?.aborted ? 1 : DEFAULT_TIMEOUT_MS;
      const response = await page.goto(url.toString(), {
        waitUntil: "domcontentloaded",
        timeout
      });
      try {
        await page.waitForLoadState("networkidle", {
          timeout: 2_000
        });
      } catch {
        // Keep the already rendered DOM when the page never becomes fully idle.
      }
      await scrollToTriggerLazyContent(page, input.signal);
      const [html, finalUrl, title] = await Promise.all([page.content(), page.url(), page.title()]);
      return {
        url: input.url,
        finalUrl,
        titleHint: title || null,
        contentType: response?.headers()["content-type"] ?? "text/html",
        statusCode: response?.status() ?? 200,
        bodyKind: "html",
        bodyText: html,
        provider: this.name
      };
    } finally {
      await browser.close();
    }
  }
}

/**
 * Incrementally scrolls long pages so IntersectionObserver / viewport-gated portal feeds render.
 */
async function scrollToTriggerLazyContent(
  page: {
    evaluate: <T>(fn: () => T) => Promise<T>;
    waitForTimeout: (ms: number) => Promise<void>;
    waitForLoadState: (state: "networkidle", options?: { timeout?: number }) => Promise<void>;
  },
  signal?: AbortSignal
): Promise<void> {
  const maxSteps = 10;
  const stepDelayMs = 250;
  const startedAt = Date.now();
  const maxDurationMs = 3_500;

  let moved = false;
  for (let step = 0; step < maxSteps; step += 1) {
    if (signal?.aborted || Date.now() - startedAt >= maxDurationMs) {
      break;
    }
    const status = await page.evaluate(() => {
      const doc = document.documentElement;
      const scrollHeight = Math.max(doc?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0);
      const viewportHeight = window.innerHeight || 720;
      const currentY = window.scrollY || window.pageYOffset || 0;
      if (scrollHeight <= viewportHeight + 40 || currentY + viewportHeight >= scrollHeight - 20) {
        return { done: true, scrolled: false };
      }
      window.scrollBy(0, Math.round(viewportHeight * 0.9));
      return { done: false, scrolled: true };
    });
    if (status.scrolled) {
      moved = true;
      await page.waitForTimeout(stepDelayMs);
    }
    if (status.done) {
      break;
    }
  }

  if (moved && !signal?.aborted) {
    try {
      await page.waitForLoadState("networkidle", { timeout: 1_200 });
    } catch {
      // Best-effort settle after lazy loads.
    }
  }
}
