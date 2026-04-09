import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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

  try {
    try {
      const opened = await manager.open({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser",
        url: `data:text/html,${encodeURIComponent(`
          <html>
            <head><title>Browser Test</title></head>
            <body>
              <button id="primary-button">Launch</button>
              <input id="name-input" />
              <script>
                document.getElementById("primary-button").addEventListener("click", () => {
                  document.body.setAttribute("data-clicked", "yes");
                });
              </script>
            </body>
          </html>
        `)}`
      });

      assert.equal(opened.title, "Browser Test");
      assert.ok(opened.url?.startsWith("data:text/html"));
      assert.ok(opened.interactables.some((item) => item.selector.includes("#primary-button")));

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
        selector: "#primary-button"
      });
      assert.equal(clicked.lastAction, "click #primary-button");

      const inspected = await manager.inspect({
        rootPath: workspaceRoot,
        workspaceId: "ws_test",
        sessionId: "session_browser"
      });
      assert.match(inspected.textPreview, /Launch/);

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
    await manager.dispose();
  }
});
