import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { StorageLayout } from "../persistence/storageLayout.ts";
import { BrowserSessionManager, resolveBrowserExecutablePath } from "./BrowserSessionManager.ts";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("BrowserSessionManager opens, inspects, acts, and screenshots a live page", async (t) => {
  const dataRoot = createTempDir("paopao-browser-data-");
  const workspaceRoot = createTempDir("paopao-browser-workspace-");
  const storageLayout = new StorageLayout({
    dataRoot,
    workspaceIdFromRoot: () => "ws_test"
  });
  const manager = new BrowserSessionManager({
    storageLayout,
    nowIso: () => "2026-04-09T12:00:00.000Z"
  });

  // 启动本地 HTTP 测服用于测试真实的 HTML 加载和异步 API 请求捕获
  const server = http.createServer((req, res) => {
    if (req.url === "/api/doc") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength('{"code":0,"title":"OrderAPI"}')
      });
      res.end('{"code":0,"title":"OrderAPI"}');
      return;
    }

    if (req.url === "/api/error") {
      res.writeHead(400, {
        "Content-Type": "application/json"
      });
      res.end('{"error":"InvalidParameter","code":40001}');
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`
      <!DOCTYPE html>
      <html>
        <head><title>Browser Test</title></head>
        <body>
          <nav><a href="#nav">Nav item 1</a></nav>
          <main id="main-content">
            <h1>Article Main Header</h1>
            <p>This is the main article content that should be discovered.</p>
            <div id="target-block">Specific target block text for selector test.</div>
          </main>
          <button id="primary-button">Launch</button>
          <input id="name-input" />
          <script>
            document.getElementById("primary-button").addEventListener("click", () => {
              document.body.setAttribute("data-clicked", "yes");
              // 触发 API 请求测试网络捕获
              fetch("/api/doc");
              fetch("/api/error");
            });
          </script>
        </body>
      </html>
    `);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as { port: number };
  const testUrl = `http://127.0.0.1:${address.port}/`;

  try {
    try {
      const opened = await manager.open({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser",
        url: testUrl
      });

      assert.equal(opened.title, "Browser Test");
      assert.ok(opened.url?.startsWith("http://127.0.0.1"));
      const primaryButton = opened.interactables.find((item) => item.selector.includes("#primary-button"));
      assert.ok(primaryButton, "Should find primary button");
      assert.ok(primaryButton.ref?.startsWith("@e"), "Should assign @eN ref to interactable element");

      const typed = await manager.act({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser",
        action: "type",
        selector: "#name-input",
        value: "PaoPao"
      });
      assert.equal(typed.lastAction, "type #name-input");

      const clicked = await manager.act({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser",
        action: "click",
        selector: primaryButton.ref!
      });
      assert.equal(clicked.lastAction, `click ${primaryButton.ref}`);

      // 等待微任务与网络响应在浏览器中落地
      await new Promise((resolve) => setTimeout(resolve, 80));

      // 1. 默认 inspect：触发智能正文识别（识别到 main）
      const inspectedDefault = await manager.inspect({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser"
      });
      assert.equal(inspectedDefault.inspectedSelector, "main");
      assert.match(inspectedDefault.textPreview, /Article Main Header/);
      assert.match(inspectedDefault.textPreview, /main article content/);

      // 验证网络请求捕获：成功捕获到 /api/doc 和 /api/error (含 400 状态码与报错 bodyPreview)
      const docReq = inspectedDefault.networkRequests?.find((r) => r.url.includes("/api/doc"));
      assert.ok(docReq, "Should capture /api/doc network request");
      assert.equal(docReq?.status, 200);
      assert.match(docReq?.bodyPreview ?? "", /OrderAPI/);

      const errReq = inspectedDefault.networkRequests?.find((r) => r.url.includes("/api/error"));
      assert.ok(errReq, "Should capture /api/error network request");
      assert.equal(errReq?.status, 400);
      assert.match(errReq?.bodyPreview ?? "", /InvalidParameter/);

      // 2. 指定 selector inspect：只提取特定节点
      const inspectedSelector = await manager.inspect({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser",
        selector: "#target-block"
      });
      assert.equal(inspectedSelector.inspectedSelector, "#target-block");
      assert.match(inspectedSelector.textPreview, /Specific target block text for selector test/);
      assert.ok(!inspectedSelector.textPreview.includes("Nav item 1"));

      // 3. 不存在的 selector：给出友好提示
      const inspectedNotFound = await manager.inspect({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser",
        selector: "#non-existent"
      });
      assert.match(inspectedNotFound.textPreview, /Selector "#non-existent" not found/);

      // 4. 语法错误 selector：优雅防御，不抛出异常崩溃
      const inspectedInvalidSyntax = await manager.inspect({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser",
        selector: "//div[@id='xpath-not-css']"
      });
      assert.match(inspectedInvalidSyntax.textPreview, /Invalid CSS selector/);

      const screenshot = await manager.screenshot({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser"
      });
      assert.ok(screenshot.lastScreenshotPath);
      assert.equal(fs.existsSync(screenshot.lastScreenshotPath!), true);

      const persisted = manager.readSession(workspaceRoot, "ws_test", "session_browser");
      assert.ok(persisted);
      assert.equal(persisted?.title, "Browser Test");

      // 验证 close 方法与资源释放
      const closed = await manager.close(workspaceRoot, "ws_test", "session_browser");
      assert.equal(closed?.live, false);
      assert.equal(closed?.status, "closed");
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("Could not find Chrome") &&
        resolveBrowserExecutablePath() === null
      ) {
        t.skip("No system browser or Puppeteer-managed Chrome is available in this environment.");
        return;
      }
      throw error;
    }
  } finally {
    server.close();
    await manager.dispose();
  }
});
