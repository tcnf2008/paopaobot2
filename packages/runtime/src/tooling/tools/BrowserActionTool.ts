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

export const BrowserActionTool = buildTool({
  name: "BrowserAction",
  description: "对当前 live browser page 执行 click、type、press、scroll、select 或 wait_for 操作。",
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
      throw new Error("Unsupported browser action.");
    }

    const direction = coerceOptionalString(input.direction, "direction");
    if (direction && direction !== "up" && direction !== "down") {
      throw new Error("direction must be up or down.");
    }

    return {
      action: action as BrowserActionInput["action"],
      selector: coerceOptionalString(input.selector, "selector"),
      value: coerceOptionalString(input.value, "value"),
      key: coerceOptionalString(input.key, "key"),
      direction: direction as BrowserActionInput["direction"] | undefined,
      amount: coerceOptionalInteger(input.amount, "amount")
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
