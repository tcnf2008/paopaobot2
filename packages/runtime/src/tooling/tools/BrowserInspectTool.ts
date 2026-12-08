import { buildTool } from "../buildTool.ts";
import { coerceOptionalInteger, coerceOptionalString } from "../common.ts";

type BrowserInspectToolInput = {
  selector?: string;
  max_chars?: number;
};

function formatSummary(
  snapshot: Awaited<ReturnType<NonNullable<import("../types.ts").ToolExecutionContext["inspectBrowserPage"]>>>
): string {
  const interactables = snapshot.interactables
    .slice(0, 30)
    .map((item) => {
      const attrs = [
        item.type ? `type=${item.type}` : null,
        item.role ? `role=${item.role}` : null,
        item.placeholder ? `placeholder="${item.placeholder}"` : null,
        item.value ? `value="${item.value}"` : null,
        typeof item.checked === "boolean" ? `checked=${item.checked}` : null,
        item.inViewport ? "in_viewport" : null,
        item.disabled ? "disabled" : null
      ]
        .filter(Boolean)
        .join(", ");
      const prefix = item.ref ? `${item.ref} ` : "";
      const label = item.text ? `"${item.text}"` : "";
      return `- ${prefix}<${item.tagName}> ${label} ${attrs ? `(${attrs})` : ""} [${item.selector}]`.trim();
    })
    .join("\n");

  const networkList = (snapshot.networkRequests ?? [])
    .slice(-10)
    .map((req) => {
      const preview = req.bodyPreview ? ` -> ${req.bodyPreview.slice(0, 120).replace(/\s+/g, " ")}` : "";
      return `- [${req.method} ${req.status}] ${req.url} (${req.contentType ?? req.resourceType})${preview}`;
    })
    .join("\n");

  const pieces = [
    `title: ${snapshot.title ?? "(untitled)"}`,
    `url: ${snapshot.url ?? "(none)"}`,
    snapshot.inspectedSelector ? `inspected_selector: ${snapshot.inspectedSelector}` : null,
    `text_preview:\n${snapshot.textPreview || "(empty)"}`,
    interactables ? `interactables:\n${interactables}` : "interactables: (none)",
    networkList ? `recent_network_requests (XHR/Fetch):\n${networkList}` : null
  ].filter(Boolean);

  return pieces.join("\n\n");
}

export const BrowserInspectTool = buildTool({
  name: "BrowserInspect",
  description:
    "检查当前浏览器页面，返回标题、URL、正文预览、可交互元素以及页面最近触发的异步网络请求（XHR/Fetch API）。支持指定 selector 提取特定正文区域，支持 max_chars 扩展返回字符上限。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      selector: {
        type: "string",
        description:
          "可选的 CSS 选择器（如 'main', 'article', '#content', 'table' 等）。指定时将提取该元素内的文本内容；未指定时将智能优先提取正文主体区域。"
      },
      max_chars: {
        type: "integer",
        minimum: 200,
        maximum: 50000,
        description: "可选的最大文本字符数，默认 4000，最大支持 50000。"
      }
    }
  },
  isReadOnly: true,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): BrowserInspectToolInput {
    const selector = coerceOptionalString(input.selector, "selector");
    const maxChars = coerceOptionalInteger(input.max_chars, "max_chars");
    if (typeof maxChars === "number" && (maxChars < 200 || maxChars > 50_000)) {
      throw new Error("max_chars must be between 200 and 50000.");
    }
    return {
      selector,
      max_chars: maxChars
    };
  },
  getInputSummary(input) {
    const pieces: string[] = [];
    if (input.selector) {
      pieces.push(`selector=${input.selector}`);
    }
    if (typeof input.max_chars === "number") {
      pieces.push(`max_chars=${input.max_chars}`);
    }
    return pieces.length > 0 ? pieces.join(" ") : "inspect browser page";
  },
  getStepTitle(input) {
    return input.selector ? `Inspect browser page (${input.selector})` : "Inspect browser page";
  },
  async execute(input, context) {
    if (!context.inspectBrowserPage || !context.sessionId || !context.workspaceId) {
      throw new Error("Browser automation is not available in this runtime.");
    }

    const snapshot = await context.inspectBrowserPage({
      workspaceRoot: context.workspaceRoot,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId,
      selector: input.selector,
      maxChars: input.max_chars
    });
    const rawOutputText = formatSummary(snapshot);
    return {
      rawOutputText,
      preview: rawOutputText.slice(0, 4_000),
      mimeType: "text/plain",
      artifactKind: "report" as const,
      llmContent: {
        session_id: snapshot.sessionId,
        status: snapshot.status,
        live: snapshot.live,
        title: snapshot.title,
        url: snapshot.url,
        inspected_selector: snapshot.inspectedSelector ?? null,
        text_preview: snapshot.textPreview,
        interactables: snapshot.interactables,
        network_requests: (snapshot.networkRequests ?? []).slice(-15).map((req) => ({
          url: req.url,
          method: req.method,
          status: req.status,
          resource_type: req.resourceType,
          content_type: req.contentType,
          body_preview: req.bodyPreview ?? null
        }))
      }
    };
  }
});
