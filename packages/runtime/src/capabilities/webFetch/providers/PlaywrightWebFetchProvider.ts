import { resolveBrowserExecutablePath } from "../../../browser/BrowserSessionManager.ts";
import type { RawWebPage, WebFetchProvider } from "../types.ts";

const DEFAULT_TIMEOUT_MS = 20_000;

export class PlaywrightWebFetchProvider implements WebFetchProvider {
  readonly name = "playwright_readability";

  async fetch(input: {
    url: string;
    signal?: AbortSignal;
  }): Promise<RawWebPage> {
    const url = new URL(input.url);
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error("Only http and https URLs are supported.");
    }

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
