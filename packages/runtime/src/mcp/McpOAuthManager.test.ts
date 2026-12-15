import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { McpClientHost } from "./McpClientHost.ts";

test("McpClientHost detects 401 auth_required, runs OAuth PKCE flow, connects, and clears auth", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-mcp-oauth-data-"));
  let serverOrigin = "";
  const issuedToken = "mock-oauth-access-token-xyz";
  const registeredClients = new Map<string, string>();
  const authCodes = new Map<string, { redirectUri: string; clientId: string }>();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", serverOrigin);

    if (reqUrl.pathname === "/.well-known/oauth-protected-resource/mcp") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          resource: `${serverOrigin}/mcp`,
          authorization_servers: [`${serverOrigin}/`],
          scopes_supported: ["openid", "read_api"]
        })
      );
      return;
    }

    if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: `${serverOrigin}/`,
          authorization_endpoint: `${serverOrigin}/authorize`,
          token_endpoint: `${serverOrigin}/token`,
          registration_endpoint: `${serverOrigin}/register`,
          code_challenge_methods_supported: ["S256"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          scopes_supported: ["openid", "read_api"]
        })
      );
      return;
    }

    if (reqUrl.pathname === "/register" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { redirect_uris?: string[] };
      const clientId = "dyn_client_1";
      registeredClients.set(clientId, body.redirect_uris?.[0] ?? "");
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ client_id: clientId }));
      return;
    }

    if (reqUrl.pathname === "/authorize" && req.method === "GET") {
      const redirectUri = reqUrl.searchParams.get("redirect_uri")!;
      const state = reqUrl.searchParams.get("state")!;
      const clientId = reqUrl.searchParams.get("client_id")!;
      assert.equal(registeredClients.get(clientId), redirectUri);
      const code = "auth_code_999";
      authCodes.set(code, { redirectUri, clientId });
      const callbackUrl = new URL(redirectUri);
      callbackUrl.searchParams.set("code", code);
      callbackUrl.searchParams.set("state", state);
      res.writeHead(302, { Location: callbackUrl.toString() });
      res.end();
      return;
    }

    if (reqUrl.pathname === "/token" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const code = params.get("code") ?? "";
      const saved = authCodes.get(code);
      assert.ok(saved);
      assert.equal(params.get("client_id"), saved.clientId);
      assert.ok(params.get("code_verifier"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: issuedToken,
          refresh_token: "mock-refresh-token",
          token_type: "Bearer",
          expires_in: 3600
        })
      );
      return;
    }

    if (reqUrl.pathname === "/mcp" && req.method === "POST") {
      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${issuedToken}`) {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="${serverOrigin}/.well-known/oauth-protected-resource/mcp"`
        });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Missing Bearer token" }, id: null }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string };
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }));
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                {
                  name: "whoami",
                  description: "Get current user",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true }
                }
              ]
            }
          })
        );
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      serverOrigin = `http://127.0.0.1:${port}`;
      resolve();
    });
  });

  const host = new McpClientHost({ dataRoot });
  try {
    await host.upsertServerConfig({
      scope: "global",
      serverName: "oauth_srv",
      config: {
        type: "http",
        url: `${serverOrigin}/mcp`
      }
    });

    let snapshot = host.getSnapshot(null, null);
    assert.equal(snapshot.servers[0].status, "auth_required");
    assert.equal(snapshot.servers[0].hasOAuthToken ?? false, false);

    // 模拟浏览器访问授权 URL（触发 302 跳转至本地 /callback）
    await host.authenticateServer({
      scope: "global",
      serverName: "oauth_srv",
      openBrowser: async (authUrl) => {
        const resp = await fetch(authUrl, { redirect: "follow" });
        assert.equal(resp.status, 200);
      }
    });

    snapshot = host.getSnapshot(null, null);
    assert.equal(snapshot.servers[0].status, "connected");
    assert.equal(snapshot.servers[0].hasOAuthToken, true);
    assert.equal(snapshot.servers[0].tools.length, 1);
    assert.equal(snapshot.servers[0].tools[0].remoteToolName, "whoami");

    // 清除登录后应重新回到 auth_required
    await host.clearServerAuth({
      scope: "global",
      serverName: "oauth_srv"
    });
    snapshot = host.getSnapshot(null, null);
    assert.equal(snapshot.servers[0].status, "auth_required");
    assert.equal(snapshot.servers[0].hasOAuthToken ?? false, false);
  } finally {
    await host.disposeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("McpOAuthManager escapes XSS in callback error page and preserves token on 5xx refresh", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-mcp-oauth-sec-"));
  let tokenEndpointStatus = 503;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          code_challenge_methods_supported: ["S256"]
        })
      );
      return;
    }
    if (reqUrl.pathname === "/register") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ client_id: "client_sec" }));
      return;
    }
    if (reqUrl.pathname === "/authorize") {
      const redirectUri = reqUrl.searchParams.get("redirect_uri")!;
      const target = new URL(redirectUri);
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", `<img src=x onerror=alert(1)>`);
      res.writeHead(302, { Location: target.toString() });
      res.end();
      return;
    }
    if (reqUrl.pathname === "/token") {
      res.writeHead(tokenEndpointStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "temporarily_unavailable" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { McpOAuthManager } = await import("./McpOAuthManager.ts");
  const manager = new McpOAuthManager({ dataRoot });

  try {
    let callbackHtml = "";
    let callbackCsp = "";
    let browserTask: Promise<void> | null = null;
    await assert.rejects(
      () =>
        manager.authenticate({
          serverUrl: `${origin}/mcp`,
          openBrowser: (authUrl) => {
            browserTask = (async () => {
              const resp = await fetch(authUrl, { redirect: "follow" });
              callbackHtml = await resp.text();
              callbackCsp = resp.headers.get("content-security-policy") ?? "";
            })();
            return browserTask;
          }
        }),
      /OAuth 授权失败/
    );
    await browserTask;
    assert.ok(!callbackHtml.includes("<img src=x"));
    assert.ok(callbackHtml.includes("&lt;img src=x onerror=alert(1)&gt;"));
    assert.match(callbackCsp, /default-src 'none'/);

    // 写入一个已过期但有 refreshToken 的条目，验证 503 临时错误不会清除凭证
    const storePath = path.join(dataRoot, "mcp-oauth.json");
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        entries: {
          [`${origin}/mcp`]: {
            serverKey: `${origin}/mcp`,
            tokenEndpoint: `${origin}/token`,
            clientId: "client_sec",
            accessToken: "expired_token",
            refreshToken: "keep_me_refresh",
            expiresAt: Date.now() - 10_000,
            updatedAt: new Date().toISOString()
          }
        }
      }),
      "utf8"
    );
    const refreshed = await manager.refreshAccessToken(`${origin}/mcp`);
    assert.equal(refreshed, null);
    assert.equal(manager.hasToken(`${origin}/mcp`), true);
  } finally {
    manager.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
