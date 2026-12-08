import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { McpClientHost } from "./McpClientHost.ts";
import { getModelToolDefinitions, getToolByName } from "../tooling/registry.ts";

test("McpClientHost loads stdio MCP server config, discovers tools, calls tools, and disposes cleanly", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-mcp-data-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-mcp-ws-"));
  const serverScriptPath = path.join(workspaceRoot, "mock-mcp-server.mjs");

  fs.writeFileSync(
    serverScriptPath,
    [
      'import readline from "node:readline";',
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mock", version: "1.0.0" } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_msg", description: "Echo a message", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, annotations: { readOnlyHint: true } }] } }) + "\\n");',
      '  } else if (msg.method === "tools/call") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "echo:" + (msg.params?.arguments?.text ?? "") }], isError: false } }) + "\\n");',
      "  }",
      "});"
    ].join("\n"),
    "utf8"
  );

  fs.mkdirSync(path.join(workspaceRoot, ".paopao"), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceRoot, ".paopao", "mcp-servers.json"),
    JSON.stringify({
      mcpServers: {
        mock_srv: {
          type: "stdio",
          trusted: true,
          command: process.execPath,
          args: [serverScriptPath]
        }
      }
    }),
    "utf8"
  );

  const host = new McpClientHost({ dataRoot });
  try {
    await host.ensureLoaded(workspaceRoot);
    const found = host.searchDescriptors("echo");
    assert.equal(found.length, 1);
    assert.equal(found[0].fullToolName, "mcp__mock_srv__echo_msg");

    // 未激活前不应出现在默认工具定义中；激活后应出现
    const beforeDefs = getModelToolDefinitions(undefined, new Set());
    assert.equal(beforeDefs.some((d) => d.name === "mcp__mock_srv__echo_msg"), false);

    const afterDefs = getModelToolDefinitions(undefined, new Set(["mcp__mock_srv__echo_msg"]));
    assert.equal(afterDefs.some((d) => d.name === "mcp__mock_srv__echo_msg"), true);

    const dynamicTool = getToolByName("mcp__mock_srv__echo_msg");
    assert.equal(dynamicTool.isReadOnly, true);
    const result = await dynamicTool.execute({ text: "hello-mcp" }, {
      workspaceRoot,
      accessPermission: "workspace_only",
      appSettings: {} as never
    });
    assert.equal(result.rawOutputText, "echo:hello-mcp");
  } finally {
    await host.disposeAll();
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});
