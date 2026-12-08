import { buildTool } from "../buildTool.ts";
import { coerceRequiredString } from "../common.ts";
import { assertSafePublicHttpUrl } from "../../security/PermissionPolicyEngine.ts";

type BrowserOpenInput = {
  url: string;
};

function formatSummary(snapshot: Awaited<ReturnType<NonNullable<import("../types.ts").ToolExecutionContext["openBrowserPage"]>>>): string {
  const interactables = snapshot.interactables
    .slice(0, 8)
    .map((item) => `- ${item.selector} (${item.tagName}) ${item.text}`.trim())
    .join("\n");
  return [
    `title: ${snapshot.title ?? "(untitled)"}`,
    `url: ${snapshot.url ?? "(none)"}`,
    `live: ${snapshot.live}`,
    `last_action: ${snapshot.lastAction ?? "open"}`,
    interactables ? `interactables:\n${interactables}` : "interactables: (none)"
  ].join("\n");
}

export const BrowserOpenTool = buildTool({
  name: "BrowserOpen",
  description: "打开浏览器页面并在当前会话内维护可继续操作的 live page session。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      url: {
        type: "string",
        description: "要打开的绝对 URL。"
      }
    },
    required: ["url"]
  },
  isReadOnly: true,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): BrowserOpenInput {
    const rawUrl = coerceRequiredString(input.url, "url");
    assertSafePublicHttpUrl(rawUrl, { allowLoopback: true });
    return {
      url: rawUrl
    };
  },
  getInputSummary(input) {
    return input.url;
  },
  getStepTitle() {
    return "Open browser page";
  },
  async execute(input, context) {
    if (!context.openBrowserPage || !context.sessionId || !context.workspaceId) {
      throw new Error("Browser automation is not available in this runtime.");
    }

    const snapshot = await context.openBrowserPage({
      workspaceRoot: context.workspaceRoot,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId,
      url: input.url
    });
    const rawOutputText = formatSummary(snapshot);

    return {
      rawOutputText,
      preview: rawOutputText,
      mimeType: "text/plain",
      artifactKind: "report" as const,
      llmContent: {
        session_id: snapshot.sessionId,
        status: snapshot.status,
        live: snapshot.live,
        title: snapshot.title,
        url: snapshot.url,
        last_action: snapshot.lastAction,
        interactables: snapshot.interactables
      }
    };
  }
});
