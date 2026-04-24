import { buildTool } from "../buildTool.ts";

function formatSummary(snapshot: Awaited<ReturnType<NonNullable<import("../types.ts").ToolExecutionContext["inspectBrowserPage"]>>>): string {
  const interactables = snapshot.interactables
    .slice(0, 12)
    .map((item) => `- ${item.selector} (${item.tagName}) ${item.text}`.trim())
    .join("\n");
  return [
    `title: ${snapshot.title ?? "(untitled)"}`,
    `url: ${snapshot.url ?? "(none)"}`,
    `text_preview: ${snapshot.textPreview || "(empty)"}`,
    interactables ? `interactables:\n${interactables}` : "interactables: (none)"
  ].join("\n\n");
}

export const BrowserInspectTool = buildTool({
  name: "BrowserInspect",
  description: "检查当前浏览器页面，返回标题、URL、正文预览和可交互元素摘要。",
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
    return "inspect browser page";
  },
  getStepTitle() {
    return "Inspect browser page";
  },
  async execute(_input, context) {
    if (!context.inspectBrowserPage || !context.sessionId || !context.workspaceId) {
      throw new Error("Browser automation is not available in this runtime.");
    }

    const snapshot = await context.inspectBrowserPage({
      workspaceRoot: context.workspaceRoot,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId
    });
    const rawOutputText = formatSummary(snapshot);
    return {
      rawOutputText,
      preview: rawOutputText.slice(0, 2_000),
      mimeType: "text/plain",
      artifactKind: "report" as const,
      llmContent: {
        session_id: snapshot.sessionId,
        status: snapshot.status,
        live: snapshot.live,
        title: snapshot.title,
        url: snapshot.url,
        text_preview: snapshot.textPreview,
        interactables: snapshot.interactables
      }
    };
  }
});
