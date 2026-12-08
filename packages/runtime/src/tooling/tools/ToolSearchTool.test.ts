import assert from "node:assert/strict";
import test from "node:test";
import { ToolSearchTool } from "./ToolSearchTool.ts";

test("ToolSearchTool activates matched MCP tools for current session", async () => {
  const activated: string[] = [];
  const result = await ToolSearchTool.execute(
    { query: "github", max_results: 5 },
    {
      workspaceRoot: "/tmp/ws",
      sessionId: "sess_1",
      accessPermission: "workspace_only",
      appSettings: {} as never,
      searchDynamicTools: async () => [
        {
          serverName: "github",
          remoteToolName: "list_issues",
          fullToolName: "mcp__github__list_issues",
          description: "List GitHub issues",
          inputSchema: { type: "object", properties: {} },
          autoApprove: false
        }
      ],
      activateDynamicTools: (_sessionId, names) => {
        activated.push(...names);
      }
    }
  );

  assert.deepEqual(activated, ["mcp__github__list_issues"]);
  assert.match(result.rawOutputText, /mcp__github__list_issues/);
});
