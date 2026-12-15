import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Logger } from "pino";

type OAuthProtectedResourceMetadata = {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
};

type OAuthAuthorizationServerMetadata = {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
};

export type StoredMcpOAuthEntry = {
  serverKey: string;
  resource?: string;
  authorizationServer?: string;
  tokenEndpoint?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  scope?: string;
  expiresAt?: number;
  updatedAt: string;
};

type StoredMcpOAuthFile = {
  entries: Record<string, StoredMcpOAuthEntry>;
};

export class McpAuthRequiredError extends Error {
  constructor(
    message: string,
    readonly wwwAuthenticateHeader?: string | null
  ) {
    super(message);
    this.name = "McpAuthRequiredError";
  }
}

function normalizeServerKey(serverUrl: string): string {
  const parsed = new URL(serverUrl);
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.origin}${pathname}`;
}

function tryNormalizeServerKey(serverUrl: string): string | null {
  try {
    return normalizeServerKey(serverUrl);
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]";
}

function assertSafeHttpUrl(rawUrl: string, label: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} 必须是 http:// 或 https:// 协议: ${rawUrl}`);
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`${label} 在非本地回环地址上必须使用 https:// 协议: ${rawUrl}`);
  }
  return parsed;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
  const codeChallenge = base64UrlEncode(crypto.createHash("sha256").update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

export function parseWwwAuthenticateHeader(header: string | null | undefined): {
  resourceMetadataUrl?: string;
  scope?: string;
} {
  if (!header) {
    return {};
  }
  const resourceMetadataMatch = header.match(/resource_metadata=(?:"([^"]+)"|([^\s,]+))/i);
  const scopeMatch = header.match(/scope=(?:"([^"]+)"|([^\s,]+))/i);
  return {
    resourceMetadataUrl: (resourceMetadataMatch?.[1] ?? resourceMetadataMatch?.[2])?.trim(),
    scope: (scopeMatch?.[1] ?? scopeMatch?.[2])?.trim()
  };
}

const CALLBACK_SECURITY_HEADERS: http.OutgoingHttpHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
  "X-Content-Type-Options": "nosniff",
  Connection: "close"
};

function renderCallbackHtml(success: boolean, message: string): string {
  const title = escapeHtml(success ? "MCP 认证成功" : "MCP 认证失败");
  const safeMessage = escapeHtml(message);
  const accent = success ? "#22c55e" : "#ef4444";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #f8fafc; display: grid; place-items: center; min-height: 100vh; }
    .card { max-width: 440px; padding: 28px 32px; border-radius: 16px; background: #1e293b; border: 1px solid rgba(148,163,184,0.2); box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: #0f172a; background: ${accent}; margin-bottom: 12px; }
    h1 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0; color: #cbd5e1; font-size: 14px; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${success ? "授权完成" : "授权中断"}</div>
    <h1>${title}</h1>
    <p>${safeMessage}</p>
  </div>
</body>
</html>`;
}

export class McpOAuthManager {
  private readonly storePath: string;
  private readonly refreshPromises = new Map<string, Promise<string | null>>();
  private readonly activeAuthControllers = new Map<string, AbortController>();
  private cachedStore: { mtimeMs: number; size: number; data: StoredMcpOAuthFile } | null = null;

  constructor(
    private readonly options: {
      dataRoot?: string;
      logger?: Logger;
      authTimeoutMs?: number;
    } = {}
  ) {
    const root = options.dataRoot ?? path.join(os.homedir(), ".paopao");
    this.storePath = path.join(root, "mcp-oauth.json");
  }

  dispose(): void {
    for (const controller of this.activeAuthControllers.values()) {
      controller.abort();
    }
    this.activeAuthControllers.clear();
  }

  private readStore(bypassCache = false): StoredMcpOAuthFile {
    try {
      if (!fs.existsSync(this.storePath)) {
        this.cachedStore = null;
        return { entries: {} };
      }
      const stat = fs.statSync(this.storePath);
      if (
        !bypassCache &&
        this.cachedStore &&
        this.cachedStore.mtimeMs === stat.mtimeMs &&
        this.cachedStore.size === stat.size
      ) {
        return { entries: { ...this.cachedStore.data.entries } };
      }
      const parsed = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as StoredMcpOAuthFile;
      const data: StoredMcpOAuthFile =
        parsed?.entries && typeof parsed.entries === "object" ? { entries: { ...parsed.entries } } : { entries: {} };
      this.cachedStore = { mtimeMs: stat.mtimeMs, size: stat.size, data };
      return { entries: { ...data.entries } };
    } catch (error) {
      this.options.logger?.warn({ err: error, storePath: this.storePath }, "Failed to read MCP OAuth store");
      this.cachedStore = null;
      return { entries: {} };
    }
  }

  private writeStore(data: StoredMcpOAuthFile): void {
    const dir = path.dirname(this.storePath);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = `${this.storePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
      fs.renameSync(tempPath, this.storePath);
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(this.storePath, 0o600);
        } catch {
          // ignore chmod failures on unsupported filesystems
        }
      }
      const stat = fs.statSync(this.storePath);
      this.cachedStore = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        data: { entries: { ...data.entries } }
      };
    } catch (error) {
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      } catch {
        // ignore cleanup error
      }
      throw error;
    }
  }

  private updateEntry(
    key: string,
    updater: (current: StoredMcpOAuthEntry | undefined) => StoredMcpOAuthEntry | undefined
  ): void {
    // 写盘前始终绕过缓存读取磁盘最新状态，避免并发刷新/认证产生 Lost Update
    const latest = this.readStore(true);
    const next = updater(latest.entries[key]);
    if (next) {
      latest.entries[key] = next;
    } else {
      delete latest.entries[key];
    }
    this.writeStore(latest);
  }

  hasToken(serverUrl: string): boolean {
    const key = tryNormalizeServerKey(serverUrl);
    if (!key) {
      return false;
    }
    const entry = this.readStore().entries[key];
    return Boolean(entry?.accessToken || entry?.refreshToken);
  }

  clearToken(serverUrl: string): void {
    const key = tryNormalizeServerKey(serverUrl);
    if (!key) {
      return;
    }
    const latest = this.readStore(true);
    if (latest.entries[key]) {
      delete latest.entries[key];
      this.writeStore(latest);
    }
  }

  async getValidAccessToken(serverUrl: string): Promise<string | null> {
    const key = tryNormalizeServerKey(serverUrl);
    if (!key) {
      return null;
    }
    const entry = this.readStore().entries[key];
    if (!entry) {
      return null;
    }
    const now = Date.now();
    if (entry.accessToken && (!entry.expiresAt || entry.expiresAt - 60_000 > now)) {
      return entry.accessToken;
    }
    if (entry.refreshToken && entry.tokenEndpoint) {
      return this.refreshAccessToken(serverUrl);
    }
    return null;
  }

  async refreshAccessToken(serverUrl: string): Promise<string | null> {
    const key = normalizeServerKey(serverUrl);
    const existing = this.refreshPromises.get(key);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const store = this.readStore();
      const entry = store.entries[key];
      if (!entry?.refreshToken || !entry.tokenEndpoint) {
        return null;
      }

      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: entry.refreshToken
      });
      if (entry.clientId) {
        body.set("client_id", entry.clientId);
      }
      if (entry.clientSecret) {
        body.set("client_secret", entry.clientSecret);
      }

      try {
        const response = await fetch(assertSafeHttpUrl(entry.tokenEndpoint, "Token endpoint").toString(), {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json"
          },
          body: body.toString(),
          signal: AbortSignal.timeout(15_000)
        });
        if (!response.ok) {
          this.options.logger?.warn({ status: response.status, serverKey: key }, "MCP OAuth token refresh failed");
          // 仅在明确的客户端凭证失效（400/401）时清理凭证，避免 5xx/429 临时故障永久删除 refreshToken
          if (response.status === 400 || response.status === 401) {
            this.clearToken(serverUrl);
          }
          return null;
        }
        const tokenPayload = (await response.json()) as {
          access_token?: string;
          refresh_token?: string;
          token_type?: string;
          expires_in?: number;
          scope?: string;
        };
        if (!tokenPayload.access_token) {
          this.clearToken(serverUrl);
          return null;
        }
        this.updateEntry(key, (latestEntry) => {
          const base = latestEntry ?? entry;
          return {
            ...base,
            accessToken: tokenPayload.access_token,
            refreshToken: tokenPayload.refresh_token ?? base.refreshToken,
            tokenType: tokenPayload.token_type ?? base.tokenType ?? "Bearer",
            scope: tokenPayload.scope ?? base.scope,
            expiresAt:
              typeof tokenPayload.expires_in === "number" && tokenPayload.expires_in > 0
                ? Date.now() + tokenPayload.expires_in * 1000
                : base.expiresAt,
            updatedAt: new Date().toISOString()
          };
        });
        return tokenPayload.access_token;
      } catch (error) {
        this.options.logger?.warn({ err: error, serverKey: key }, "MCP OAuth token refresh threw error");
        return null;
      }
    })();

    this.refreshPromises.set(key, promise);
    try {
      return await promise;
    } finally {
      this.refreshPromises.delete(key);
    }
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const safeUrl = assertSafeHttpUrl(url, "OAuth metadata URL").toString();
    const response = await fetch(safeUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) {
      throw new Error(`请求 OAuth 元数据失败 (${response.status}): ${safeUrl}`);
    }
    return (await response.json()) as T;
  }

  async discoverOAuthMetadata(
    serverUrl: string,
    wwwAuthenticateHeader?: string | null
  ): Promise<{
    resource: string;
    authorizationServerUrl: string;
    authMetadata: OAuthAuthorizationServerMetadata;
    scopes: string[];
  }> {
    const parsedServer = assertSafeHttpUrl(serverUrl, "MCP server URL");
    const parsedHeader = parseWwwAuthenticateHeader(wwwAuthenticateHeader);

    const candidateProtectedUrls = [
      parsedHeader.resourceMetadataUrl,
      `${parsedServer.origin}/.well-known/oauth-protected-resource${parsedServer.pathname === "/" ? "" : parsedServer.pathname}`,
      `${parsedServer.origin}/.well-known/oauth-protected-resource`
    ].filter((item): item is string => Boolean(item));

    let protectedMeta: OAuthProtectedResourceMetadata | null = null;
    for (const candidate of candidateProtectedUrls) {
      try {
        protectedMeta = await this.fetchJson<OAuthProtectedResourceMetadata>(candidate);
        if (protectedMeta?.authorization_servers?.length) {
          break;
        }
      } catch {
        // try next candidate
      }
    }

    const authServerUrl = protectedMeta?.authorization_servers?.[0] ?? parsedServer.origin;
    const parsedAuthServer = assertSafeHttpUrl(authServerUrl, "Authorization server URL");
    const authPath = parsedAuthServer.pathname.replace(/\/+$/, "");
    const hasAuthPath = authPath.length > 0 && authPath !== "/";

    // 按 RFC 8414 §3 优先尝试带路径的 authorization server 元数据地址，再回退到根路径
    const candidateAuthMetaUrls = Array.from(
      new Set([
        ...(hasAuthPath
          ? [
              `${parsedAuthServer.origin}/.well-known/oauth-authorization-server${authPath}`,
              `${parsedAuthServer.origin}${authPath}/.well-known/openid-configuration`
            ]
          : []),
        `${parsedAuthServer.origin}/.well-known/oauth-authorization-server`,
        `${parsedAuthServer.origin}/.well-known/openid-configuration`
      ])
    );

    let authMetadata: OAuthAuthorizationServerMetadata | null = null;
    for (const candidate of candidateAuthMetaUrls) {
      try {
        const meta = await this.fetchJson<OAuthAuthorizationServerMetadata>(candidate);
        if (meta?.authorization_endpoint && meta?.token_endpoint) {
          authMetadata = meta;
          break;
        }
      } catch {
        // try next candidate
      }
    }

    if (!authMetadata) {
      throw new Error(`未能从 ${parsedAuthServer.origin} 发现有效的 OAuth 授权服务器元数据。`);
    }

    if (
      Array.isArray(authMetadata.code_challenge_methods_supported) &&
      authMetadata.code_challenge_methods_supported.length > 0 &&
      !authMetadata.code_challenge_methods_supported.includes("S256")
    ) {
      throw new Error("OAuth 授权服务器不支持 PKCE S256。");
    }

    const headerScopes = parsedHeader.scope ? parsedHeader.scope.split(/\s+/).filter(Boolean) : [];
    const scopes =
      headerScopes.length > 0
        ? headerScopes
        : (protectedMeta?.scopes_supported ?? authMetadata.scopes_supported ?? []);

    return {
      resource: protectedMeta?.resource ?? normalizeServerKey(serverUrl),
      authorizationServerUrl: authServerUrl,
      authMetadata,
      scopes
    };
  }

  private async registerDynamicClient(
    registrationEndpoint: string,
    redirectUri: string
  ): Promise<{ clientId: string; clientSecret?: string }> {
    const safeUrl = assertSafeHttpUrl(registrationEndpoint, "Registration endpoint").toString();
    const response = await fetch(safeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({
        client_name: "PaopaoBot Desktop",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none"
      }),
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`OAuth 动态客户端注册失败 (${response.status}): ${text.slice(0, 200)}`);
    }
    const data = (await response.json()) as {
      client_id?: string;
      client_secret?: string;
    };
    if (!data.client_id) {
      throw new Error("OAuth 动态客户端注册未返回 client_id。");
    }
    return {
      clientId: data.client_id,
      clientSecret: data.client_secret
    };
  }

  async authenticate(input: {
    serverUrl: string;
    wwwAuthenticateHeader?: string | null;
    openBrowser: (authUrl: string) => Promise<void> | void;
  }): Promise<StoredMcpOAuthEntry> {
    const key = normalizeServerKey(input.serverUrl);
    // 若同一服务已有进行中的 OAuth 登录，先中止旧的回调服务与等待
    const previousController = this.activeAuthControllers.get(key);
    if (previousController) {
      previousController.abort();
    }
    const authController = new AbortController();
    this.activeAuthControllers.set(key, authController);

    try {
      return await this.authenticateInternal(key, input, authController.signal);
    } finally {
      if (this.activeAuthControllers.get(key) === authController) {
        this.activeAuthControllers.delete(key);
      }
    }
  }

  private async authenticateInternal(
    key: string,
    input: {
      serverUrl: string;
      wwwAuthenticateHeader?: string | null;
      openBrowser: (authUrl: string) => Promise<void> | void;
    },
    abortSignal: AbortSignal
  ): Promise<StoredMcpOAuthEntry> {
    const { resource, authorizationServerUrl, authMetadata, scopes } =
      await this.discoverOAuthMetadata(input.serverUrl, input.wwwAuthenticateHeader);

    if (abortSignal.aborted) {
      throw new Error("OAuth 认证已取消。");
    }

    const safeAuthEndpoint = assertSafeHttpUrl(
      authMetadata.authorization_endpoint,
      "Authorization endpoint"
    );
    const safeTokenEndpoint = assertSafeHttpUrl(authMetadata.token_endpoint, "Token endpoint");

    const state = base64UrlEncode(crypto.randomBytes(24));
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const timeoutMs = this.options.authTimeoutMs ?? 180_000;

    let callbackServer: http.Server | null = null;
    let timer: NodeJS.Timeout | null = null;
    let onAbort: (() => void) | null = null;
    const registeredClientRef: {
      current: { clientId: string; clientSecret?: string; redirectUri: string } | null;
    } = { current: null };
    const codePromise = new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
      let settled = false;
      const failOnce = (error: Error) => {
        if (!settled) {
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          reject(error);
        }
      };

      onAbort = () => {
        failOnce(new Error("OAuth 认证已取消。"));
      };
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener("abort", onAbort, { once: true });

      timer = setTimeout(() => {
        failOnce(new Error("浏览器 OAuth 登录超时，请重试。"));
      }, timeoutMs);

      callbackServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (reqUrl.pathname !== "/callback") {
          res.writeHead(404, { Connection: "close" });
          res.end("Not found");
          return;
        }
        const returnedState = reqUrl.searchParams.get("state");
        const errorParam = reqUrl.searchParams.get("error");
        const errorDesc = reqUrl.searchParams.get("error_description");
        const code = reqUrl.searchParams.get("code");

        if (errorParam) {
          res.writeHead(400, CALLBACK_SECURITY_HEADERS);
          res.end(renderCallbackHtml(false, errorDesc || `授权被拒绝 (${errorParam})，可关闭此页面。`));
          failOnce(new Error(`OAuth 授权失败: ${errorDesc || errorParam}`));
          return;
        }

        if (!code || returnedState !== state) {
          res.writeHead(400, CALLBACK_SECURITY_HEADERS);
          res.end(renderCallbackHtml(false, "无效的授权回调参数（state 不匹配或缺少 code）。"));
          failOnce(new Error("OAuth 回调校验失败（state 不匹配或缺少 code）。"));
          return;
        }

        res.writeHead(200, CALLBACK_SECURITY_HEADERS);
        res.end(renderCallbackHtml(true, "认证已完成，您可以关闭此浏览器标签页并返回泡泡Bot。"));
        if (!settled) {
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          const address = callbackServer?.address();
          const port = typeof address === "object" && address ? address.port : 0;
          resolve({
            code,
            redirectUri: `http://127.0.0.1:${port}/callback`
          });
        }
      });

      callbackServer.on("error", (error) => {
        failOnce(error instanceof Error ? error : new Error(String(error)));
      });

      callbackServer.listen(0, "127.0.0.1", async () => {
        try {
          const address = callbackServer?.address();
          const port = typeof address === "object" && address ? address.port : 0;
          const redirectUri = `http://127.0.0.1:${port}/callback`;

          if (!authMetadata.registration_endpoint) {
            throw new Error("OAuth 服务端未提供 registration_endpoint，无法完成动态客户端注册。");
          }
          const registered = await this.registerDynamicClient(
            authMetadata.registration_endpoint,
            redirectUri
          );
          if (abortSignal.aborted) {
            return;
          }
          registeredClientRef.current = {
            clientId: registered.clientId,
            clientSecret: registered.clientSecret,
            redirectUri
          };

          const authUrl = new URL(safeAuthEndpoint.toString());
          authUrl.searchParams.set("response_type", "code");
          authUrl.searchParams.set("client_id", registered.clientId);
          authUrl.searchParams.set("redirect_uri", redirectUri);
          authUrl.searchParams.set("state", state);
          authUrl.searchParams.set("code_challenge", codeChallenge);
          authUrl.searchParams.set("code_challenge_method", "S256");
          authUrl.searchParams.set("resource", resource);
          if (scopes.length > 0) {
            authUrl.searchParams.set("scope", scopes.join(" "));
          }

          // 暂存 clientId 供后续 token 交换与刷新使用（使用 updateEntry 避免覆盖其他并发条目）
          this.updateEntry(key, (existing) => ({
            ...(existing ?? { serverKey: key, updatedAt: new Date().toISOString() }),
            serverKey: key,
            resource,
            authorizationServer: authorizationServerUrl,
            tokenEndpoint: safeTokenEndpoint.toString(),
            clientId: registered.clientId,
            clientSecret: registered.clientSecret,
            redirectUri,
            updatedAt: new Date().toISOString()
          }));

          if (abortSignal.aborted) {
            return;
          }
          await input.openBrowser(authUrl.toString());
        } catch (error) {
          failOnce(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });

    try {
      const { code, redirectUri } = await codePromise;
      const diskEntry = this.readStore(true).entries[key];
      const clientId = registeredClientRef.current?.clientId ?? diskEntry?.clientId;
      const clientSecret = registeredClientRef.current?.clientSecret ?? diskEntry?.clientSecret;
      if (!clientId) {
        throw new Error("未找到已注册的 OAuth 客户端信息。");
      }

      const tokenBody = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource
      });
      if (clientSecret) {
        tokenBody.set("client_secret", clientSecret);
      }

      const tokenResponse = await fetch(safeTokenEndpoint.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: tokenBody.toString(),
        signal: AbortSignal.timeout(15_000)
      });
      if (!tokenResponse.ok) {
        const text = await tokenResponse.text().catch(() => "");
        throw new Error(`换取 OAuth Token 失败 (${tokenResponse.status}): ${text.slice(0, 200)}`);
      }
      const tokenPayload = (await tokenResponse.json()) as {
        access_token?: string;
        refresh_token?: string;
        token_type?: string;
        expires_in?: number;
        scope?: string;
      };
      if (!tokenPayload.access_token) {
        throw new Error("OAuth Token 响应中缺少 access_token。");
      }

      let savedEntry: StoredMcpOAuthEntry | null = null;
      this.updateEntry(key, (latestEntry) => {
        const base: StoredMcpOAuthEntry = latestEntry ?? {
          serverKey: key,
          resource,
          authorizationServer: authorizationServerUrl,
          tokenEndpoint: safeTokenEndpoint.toString(),
          clientId,
          clientSecret,
          redirectUri,
          updatedAt: new Date().toISOString()
        };
        savedEntry = {
          ...base,
          clientId,
          clientSecret,
          redirectUri,
          accessToken: tokenPayload.access_token,
          refreshToken: tokenPayload.refresh_token ?? base.refreshToken,
          tokenType: tokenPayload.token_type ?? "Bearer",
          scope: tokenPayload.scope ?? scopes.join(" "),
          expiresAt:
            typeof tokenPayload.expires_in === "number" && tokenPayload.expires_in > 0
              ? Date.now() + tokenPayload.expires_in * 1000
              : undefined,
          updatedAt: new Date().toISOString()
        };
        return savedEntry;
      });
      return savedEntry!;
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (onAbort) {
        abortSignal.removeEventListener("abort", onAbort);
      }
      if (callbackServer) {
        const serverToClose = callbackServer as http.Server;
        // 仅关闭空闲 Keep-Alive 连接，不截断正在发送的回调 HTML 响应；超时后兜底强制关闭
        await new Promise<void>((resolve) => {
          let closed = false;
          const done = () => {
            if (!closed) {
              closed = true;
              clearTimeout(forceCloseTimer);
              resolve();
            }
          };
          const forceCloseTimer = setTimeout(() => {
            serverToClose.closeAllConnections?.();
            done();
          }, 1_000);
          serverToClose.close(done);
          serverToClose.closeIdleConnections?.();
        });
      }
    }
  }
}
