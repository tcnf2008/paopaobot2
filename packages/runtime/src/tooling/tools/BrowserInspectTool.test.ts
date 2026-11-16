import test from "node:test";
import assert from "node:assert/strict";
import { BrowserInspectTool } from "./BrowserInspectTool.ts";
import type { ToolExecutionContext } from "../types.ts";
import type { BrowserSessionSnapshot } from "@paopao/shared";

const mockParseContext = {
  workspaceRoot: "/ws",
  accessPermission: "workspace_only" as const
};

test("BrowserInspectTool normalizes input and formats summary with network requests and selector", async () => {
  assert.equal(BrowserInspectTool.name, "BrowserInspect");

  // 1. normalizeInput
  const normalizedEmpty = BrowserInspectTool.normalizeInput({}, mockParseContext);
  assert.deepEqual(normalizedEmpty, { selector: undefined, max_chars: undefined });

  const normalizedWithArgs = BrowserInspectTool.normalizeInput(
    {
      selector: "#api-table",
      max_chars: 8000
    },
    mockParseContext
  );
  assert.deepEqual(normalizedWithArgs, { selector: "#api-table", max_chars: 8000 });

  assert.throws(() => {
    BrowserInspectTool.normalizeInput({ max_chars: 50 }, mockParseContext);
  }, /max_chars must be between 200 and 50000/);

  // 2. execute with mock inspectBrowserPage
  const mockSnapshot: BrowserSessionSnapshot = {
    sessionId: "sess_1",
    workspaceId: "ws_1",
    status: "open",
    live: true,
    url: "https://example.com/api-docs",
    title: "Example API Docs",
    openedAt: "2026-04-10T10:00:00.000Z",
    lastUpdatedAt: "2026-04-10T10:00:05.000Z",
    lastInspectionAt: "2026-04-10T10:00:05.000Z",
    lastAction: "inspect #api-table",
    lastError: null,
    lastScreenshotPath: null,
    viewport: { width: 1440, height: 960 },
    textPreview: "GET /api/v1/orders - Returns list of customer orders.",
    inspectedSelector: "#api-table",
    interactables: [
      {
        selector: "#copy-btn",
        tagName: "button",
        role: "button",
        type: "button",
        text: "Copy",
        href: null,
        disabled: false
      }
    ],
    networkRequests: [
      {
        id: "req_1",
        url: "https://example.com/api/doc/detail?id=123",
        method: "GET",
        status: 200,
        resourceType: "xhr",
        contentType: "application/json",
        timestamp: "2026-04-10T10:00:02.000Z",
        bodyPreview: '{"code":0,"data":{"name":"getOrderList"}}'
      }
    ]
  };

  let capturedInput: unknown = null;
  const mockContext = {
    workspaceRoot: "/ws",
    workspaceId: "ws_1",
    sessionId: "sess_1",
    inspectBrowserPage: async (input: unknown) => {
      capturedInput = input;
      return mockSnapshot;
    }
  } as unknown as ToolExecutionContext;

  const result = await BrowserInspectTool.execute(
    { selector: "#api-table", max_chars: 8000 },
    mockContext
  );

  assert.deepEqual(capturedInput, {
    workspaceRoot: "/ws",
    workspaceId: "ws_1",
    sessionId: "sess_1",
    selector: "#api-table",
    maxChars: 8000
  });

  // 验证返回的文本摘要中包含 selector 与网络请求
  assert.match(result.rawOutputText, /inspected_selector: #api-table/);
  assert.match(result.rawOutputText, /recent_network_requests \(XHR\/Fetch\):/);
  assert.match(result.rawOutputText, /https:\/\/example\.com\/api\/doc\/detail\?id=123/);
  assert.match(result.rawOutputText, /getOrderList/);

  // 验证 llmContent
  const llmContent = result.llmContent as Record<string, unknown>;
  assert.equal(llmContent.inspected_selector, "#api-table");
  const reqs = llmContent.network_requests as Array<Record<string, unknown>>;
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].url, "https://example.com/api/doc/detail?id=123");
  assert.equal(reqs[0].body_preview, '{"code":0,"data":{"name":"getOrderList"}}');
});
