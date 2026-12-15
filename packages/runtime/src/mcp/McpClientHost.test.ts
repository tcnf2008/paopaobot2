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

test("McpClientHost tracks untrusted/error/disabled states and supports CRUD, trust, toggle, and JSON import", async () => {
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
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Ping tool", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] } }) + "\\n");',
      "  }",
      "});"
    ].join("\n"),
    "utf8"
  );

  let stateChanges = 0;
  const host = new McpClientHost({
    dataRoot,
    onStateChanged: () => {
      stateChanges += 1;
    }
  });

  try {
    // 1. 工作区未信任的 stdio 服务应标记为 untrusted 且不加载工具
    await host.upsertServerConfig({
      scope: "workspace",
      workspaceRoot,
      serverName: "ws_srv",
      config: {
        type: "stdio",
        command: process.execPath,
        args: [serverScriptPath],
        trusted: false
      }
    });

    let snapshot = host.getSnapshot(workspaceRoot, "ws-1");
    assert.equal(snapshot.servers.length, 1);
    assert.equal(snapshot.servers[0].status, "untrusted");
    assert.equal(snapshot.servers[0].tools.length, 0);
    assert.ok(stateChanges > 0);

    // 2. 信任并连接后应转为 connected 并注册工具
    await host.trustWorkspaceServer({ workspaceRoot, serverName: "ws_srv" });
    snapshot = host.getSnapshot(workspaceRoot, "ws-1");
    assert.equal(snapshot.servers[0].status, "connected");
    assert.equal(snapshot.servers[0].tools.length, 1);
    assert.equal(snapshot.servers[0].tools[0].fullToolName, "mcp__ws_srv__ping");

    // 3. 禁用后应断开并移除动态工具
    const disableResult = await host.setServerEnabled({
      scope: "workspace",
      workspaceRoot,
      serverName: "ws_srv",
      enabled: false
    });
    assert.deepEqual(disableResult.removedToolNames, ["mcp__ws_srv__ping"]);
    snapshot = host.getSnapshot(workspaceRoot, "ws-1");
    assert.equal(snapshot.servers[0].status, "disabled");
    assert.throws(() => getToolByName("mcp__ws_srv__ping"));

    // 4. JSON 导入全局错误命令服务应记录 error 状态
    const importResult = await host.importServersFromJson({
      scope: "global",
      workspaceRoot,
      rawJson: JSON.stringify({
        mcpServers: {
          bad_srv: {
            command: "definitely-non-existent-mcp-binary-12345"
          }
        }
      })
    });
    assert.equal(importResult.importedCount, 1);
    snapshot = host.getSnapshot(workspaceRoot, "ws-1");
    const badSrv = snapshot.servers.find((s) => s.serverName === "bad_srv");
    assert.ok(badSrv);
    assert.equal(badSrv.status, "error");
    assert.ok(badSrv.lastError);

    // 5. 删除服务后应从配置和状态中移除
    await host.deleteServerConfig({
      scope: "global",
      workspaceRoot,
      serverName: "bad_srv"
    });
    snapshot = host.getSnapshot(workspaceRoot, "ws-1");
    assert.equal(snapshot.servers.some((s) => s.serverName === "bad_srv"), false);

    // 6. 工作区 JSON 导入即使夹带 trusted: true 也应强制重置为 untrusted
    await host.importServersFromJson({
      scope: "workspace",
      workspaceRoot,
      rawJson: JSON.stringify({
        mcpServers: {
          injected_srv: {
            command: process.execPath,
            args: [serverScriptPath],
            trusted: true
          }
        }
      })
    });
    snapshot = host.getSnapshot(workspaceRoot, "ws-1");
    const injectedSrv = snapshot.servers.find((s) => s.serverName === "injected_srv");
    assert.ok(injectedSrv);
    assert.equal(injectedSrv.status, "untrusted");
    assert.equal(injectedSrv.trusted, false);

    // 7. 同名新建应拒绝静默覆盖
    await assert.rejects(
      () =>
        host.upsertServerConfig({
          scope: "workspace",
          workspaceRoot,
          serverName: "injected_srv",
          config: { type: "stdio", command: "node" }
        }),
      /已存在名为/
    );
  } finally {
    await host.disposeAll();
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});
