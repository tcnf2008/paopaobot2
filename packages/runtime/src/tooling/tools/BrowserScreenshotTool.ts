import { buildTool } from "../buildTool.ts";

export const BrowserScreenshotTool = buildTool({
  name: "BrowserScreenshot",
  description: "为当前浏览器页面截图，并将截图路径附着到当前 session 的 browser state。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {}
  },
  isReadOnly: true,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput() {
    return {};
  },
  getInputSummary() {
    return "browser screenshot";
  },
  getStepTitle() {
    return "Capture browser screenshot";
  },
  async execute(_input, context) {
    if (!context.screenshotBrowserPage || !context.sessionId || !context.workspaceId) {
      throw new Error("Browser automation is not available in this runtime.");
    }

    const snapshot = await context.screenshotBrowserPage({
      workspaceRoot: context.workspaceRoot,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId
    });
    const rawOutputText = [
      `title: ${snapshot.title ?? "(untitled)"}`,
      `url: ${snapshot.url ?? "(none)"}`,
      `screenshot: ${snapshot.lastScreenshotPath ?? "(missing)"}`,
      `last_action: ${snapshot.lastAction ?? "screenshot"}`
    ].join("\n");

    return {
      rawOutputText,
      preview: rawOutputText,
      mimeType: "text/plain",
      artifactKind: "screenshot" as const,
      llmContent: {
        session_id: snapshot.sessionId,
        status: snapshot.status,
        live: snapshot.live,
        title: snapshot.title,
        url: snapshot.url,
        screenshot_path: snapshot.lastScreenshotPath
      }
    };
  }
});
