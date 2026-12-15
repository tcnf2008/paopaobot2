import { buildTool } from "../buildTool.ts";
import {
  coerceOptionalInteger,
  coerceOptionalString,
  coerceRequiredString
} from "../common.ts";

type BrowserActionInput = {
  action: "click" | "type" | "press" | "scroll" | "select" | "wait_for";
  selector?: string;
  value?: string;
  key?: string;
  direction?: "up" | "down";
  amount?: number;
};

function formatSummary(snapshot: Awaited<ReturnType<NonNullable<import("../types.ts").ToolExecutionContext["actOnBrowserPage"]>>>): string {
  return [
    `title: ${snapshot.title ?? "(untitled)"}`,
    `url: ${snapshot.url ?? "(none)"}`,
    `last_action: ${snapshot.lastAction ?? "(unknown)"}`,
    `text_preview: ${snapshot.textPreview || "(empty)"}`
  ].join("\n");
}

const BROWSER_ACTION_TOOL_DESCRIPTION = `对当前 live browser page 执行交互操作。

各 action 所需参数组合：
- click: { action: "click", selector }
- type: { action: "type", selector, value }
- select: { action: "select", selector, value }
- press: { action: "press", key }（例如 key="Enter"）
- scroll: { action: "scroll", direction?: "up"|"down", amount?: number }
- wait_for: { action: "wait_for", selector }`;

export const BrowserActionTool = buildTool({
  name: "BrowserAction",
  description: BROWSER_ACTION_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: ["click", "type", "press", "scroll", "select", "wait_for"]
      },
      selector: {
        type: "string",
        description: "目标元素 Ref ID（如 '@e1'）或 CSS selector，click/type/select/wait_for 必填。"
      },
      value: {
        type: "string",
        description: "输入文本或 select 目标值。"
      },
      key: {
        type: "string",
        description: "键盘按键，例如 Enter。"
      },
      direction: {
        type: "string",
        enum: ["up", "down"]
      },
      amount: {
        type: "integer",
        description: "滚动像素。"
      }
    },
    required: ["action"]
  },
  isReadOnly: false,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): BrowserActionInput {
    const action = coerceRequiredString(input.action, "action");
    if (!["click", "type", "press", "scroll", "select", "wait_for"].includes(action)) {
      throw new Error(
        `Unsupported browser action "${action}". Expected one of: click, type, press, scroll, select, wait_for.`
      );
    }

    const selector = coerceOptionalString(input.selector, "selector");
    const value = coerceOptionalString(input.value, "value");
    const key = coerceOptionalString(input.key, "key");
    const direction = coerceOptionalString(input.direction, "direction");
    const amount = coerceOptionalInteger(input.amount, "amount");

    if (direction && direction !== "up" && direction !== "down") {
      throw new Error("Invalid 'direction': must be 'up' or 'down'.");
    }

    if ((action === "click" || action === "wait_for") && !selector) {
      throw new Error(`BrowserAction "${action}" requires 'selector'.`);
    }
    if ((action === "type" || action === "select") && (!selector || value === undefined)) {
      throw new Error(`BrowserAction "${action}" requires both 'selector' and 'value'.`);
    }
    if (action === "press" && !key) {
      throw new Error(
        value
          ? "BrowserAction \"press\" requires 'key' (not 'value')."
          : "BrowserAction \"press\" requires 'key' (e.g. 'Enter')."
      );
    }

    return {
      action: action as BrowserActionInput["action"],
      selector,
      value,
      key,
      direction: (direction as BrowserActionInput["direction"] | undefined) ?? (action === "scroll" ? "down" : undefined),
      amount
    };
  },
  getInputSummary(input) {
    return `${input.action}${input.selector ? ` ${input.selector}` : ""}`;
  },
  getStepTitle(input) {
    return `Browser ${input.action}`;
  },
  async execute(input, context) {
    if (!context.actOnBrowserPage || !context.sessionId || !context.workspaceId) {
      throw new Error("Browser automation is not available in this runtime.");
    }

    const snapshot = await context.actOnBrowserPage({
      workspaceRoot: context.workspaceRoot,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId,
      action: input.action,
      selector: input.selector,
      value: input.value,
      key: input.key,
      direction: input.direction,
      amount: input.amount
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
        text_preview: snapshot.textPreview
      }
    };
  }
});
