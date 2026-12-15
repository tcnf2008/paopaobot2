import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Logger } from "pino";
import type {
  McpServerConfigInput,
  McpServerConnectionStatus,
  McpServerScope,
  McpServersSnapshot,
  McpServerStatusSnapshot,
  McpServerTransport,
  McpToolSummarySnapshot
} from "@paopao/shared";
import type { RuntimeToolAny } from "../tooling/types.ts";
import { clearDynamicTools, registerDynamicTools, unregisterDynamicTools } from "../tooling/registry.ts";
import { getSyncedEnvironment } from "../tooling/shellEnvironment.ts";
import { McpAuthRequiredError, McpOAuthManager } from "./McpOAuthManager.ts";
import type {
  McpCallResult,
  McpServerConfig,
  McpServerHttpConfig,
  McpServerStdioConfig,
  McpServersFileConfig,
  McpToolAnnotations,
  McpToolDescriptor
} from "./types.ts";

const DEFAULT_MCP_TIMEOUT_MS = 30_000;
const MCP_PROTOCOL_VERSION = "2024-11-05";
const MAX_STDIO_BUFFER_BYTES = 16 * 1024 * 1024;
const FORBIDDEN_SERVER_NAMES = new Set(["__proto__", "constructor", "prototype"]);

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

interface McpTransportClient {
  readonly serverName: string;
  readonly config: McpServerConfig;
  initialize(): Promise<void>;
  listTools(): Promise<McpToolDescriptor[]>;
  callTool(remoteToolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
  close(): Promise<void>;
}

function sanitizeIdentifier(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function buildMcpFullToolName(serverName: string, remoteToolName: string): string {
  return `mcp__${sanitizeIdentifier(serverName)}__${sanitizeIdentifier(remoteToolName)}`;
}

function formatMcpContentBlocks(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? content : JSON.stringify(content ?? "");
  }
  return content
    .map((block) => {
      if (block && typeof block === "object") {
        const record = block as Record<string, unknown>;
        if (record.type === "text" && typeof record.text === "string") {
          return record.text;
        }
        return JSON.stringify(record);
      }
      return String(block);
    })
    .filter(Boolean)
    .join("\n");
}

class StdioMcpClient implements McpTransportClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private buffer: Buffer = Buffer.alloc(0);
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(
    readonly serverName: string,
    readonly config: McpServerStdioConfig,
    private readonly logger?: Logger
  ) {}

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }

    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd || process.cwd(),
      env: {
        ...getSyncedEnvironment(),
        ...(this.config.env ?? {})
      } as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    this.buffer = Buffer.alloc(0);
    child.stdin.on("error", (error) => {
      // 子进程在写入瞬间退出可能触发 EPIPE，需监听避免未捕获异常崩溃主进程
      this.logger?.debug({ err: error, serverName: this.serverName }, "MCP stdio stdin error");
    });
    child.stdout.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      this.handleStdoutData(buf);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        this.logger?.debug({ serverName: this.serverName, stderr: text.slice(0, 500) }, "MCP stdio stderr");
      }
    });
    child.on("exit", (code, signal) => {
      this.initialized = false;
      this.initPromise = null;
      this.child = null;
      const reason = new Error(`MCP server "${this.serverName}" exited (code=${code}, signal=${signal}).`);
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(reason);
        this.pending.delete(id);
      }
    });
    child.on("error", (error) => {
      this.initialized = false;
      this.initPromise = null;
      this.child = null;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(error);
        this.pending.delete(id);
      }
    });

    this.child = child;
    return child;
  }

  private handleStdoutData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_STDIO_BUFFER_BYTES) {
      this.logger?.warn(
        { serverName: this.serverName, bufferBytes: this.buffer.length },
        "MCP stdio stdout buffer exceeded safety limit; resetting buffer"
      );
      this.buffer = Buffer.alloc(0);
      return;
    }

    while (this.buffer.length > 0) {
      // 跳过前导空白（仅用于探测是否 Content-Length 帧）
      let probeStart = 0;
      while (
        probeStart < this.buffer.length &&
        (this.buffer[probeStart] === 0x20 ||
          this.buffer[probeStart] === 0x09 ||
          this.buffer[probeStart] === 0x0d ||
          this.buffer[probeStart] === 0x0a)
      ) {
        probeStart += 1;
      }
      if (probeStart === this.buffer.length) {
        this.buffer = Buffer.alloc(0);
        return;
      }

      const prefixSlice = this.buffer.subarray(probeStart, probeStart + 15).toString("ascii");
      if (prefixSlice.toLowerCase() === "content-length:") {
        const headerEnd = this.buffer.indexOf("\r\n\r\n", probeStart);
        if (headerEnd === -1) {
          return;
        }
        const header = this.buffer.subarray(probeStart, headerEnd).toString("ascii");
        const lengthMatch = header.match(/Content-Length:\s*(\d+)/i);
        const bodyLength = lengthMatch ? Number.parseInt(lengthMatch[1], 10) : -1;
        if (!Number.isFinite(bodyLength) || bodyLength < 0 || bodyLength > MAX_STDIO_BUFFER_BYTES) {
          this.logger?.warn({ serverName: this.serverName, header }, "Invalid MCP stdio Content-Length header");
          this.buffer = this.buffer.subarray(headerEnd + 4);
          continue;
        }
        const bodyStart = headerEnd + 4;
        if (this.buffer.length < bodyStart + bodyLength) {
          return;
        }
        const jsonText = this.buffer.subarray(bodyStart, bodyStart + bodyLength).toString("utf8");
        this.buffer = this.buffer.subarray(bodyStart + bodyLength);
        this.dispatchRawMessage(jsonText);
        continue;
      }

      const newlineIndex = this.buffer.indexOf(0x0a);
      if (newlineIndex === -1) {
        return;
      }
      const line = this.buffer.subarray(0, newlineIndex).toString("utf8").trim();
      this.buffer = this.buffer.subarray(newlineIndex + 1);
      if (line) {
        this.dispatchRawMessage(line);
      }
    }
  }

  private dispatchRawMessage(raw: string): void {
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(raw) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof parsed.id !== "number") {
      return;
    }
    const entry = this.pending.get(parsed.id);
    if (!entry) {
      return;
    }
    clearTimeout(entry.timer);
    this.pending.delete(parsed.id);
    if (parsed.error) {
      entry.reject(new Error(parsed.error.message || `MCP error (${parsed.error.code ?? "unknown"})`));
    } else {
      entry.resolve(parsed.result);
    }
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    const child = this.ensureProcess();
    const payload = JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
    child.stdin.write(`${payload}\n`, "utf8");
  }

  private request(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const child = this.ensureProcess();
    const id = this.nextId++;
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (this.pending.delete(id)) {
          cleanup();
          reject(signal?.reason ?? new Error("MCP request aborted."));
        }
      };
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          cleanup();
          reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);

      if (signal?.aborted) {
        cleanup();
        reject(signal.reason ?? new Error("MCP request aborted."));
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer
      });

      child.stdin.write(`${payload}\n`, "utf8");
    });
  }

  async initialize(): Promise<void> {
    if (this.initialized && this.child && this.child.exitCode === null) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = (async () => {
      await this.request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "paopaobot", version: "0.1.0" }
      });
      this.sendNotification("notifications/initialized");
      this.initialized = true;
    })();
    try {
      await this.initPromise;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    await this.initialize();
    const result = (await this.request("tools/list", {})) as {
      tools?: Array<{
        name?: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
        annotations?: McpToolAnnotations;
      }>;
    } | null;
    const rawTools = result?.tools ?? [];
    return rawTools
      .filter((item): item is Required<Pick<typeof item, "name">> & typeof item => Boolean(item?.name))
      .map((item) => ({
        serverName: this.serverName,
        remoteToolName: item.name,
        fullToolName: buildMcpFullToolName(this.serverName, item.name),
        description: item.description?.trim() || `MCP tool ${item.name} from ${this.serverName}`,
        inputSchema: item.inputSchema ?? { type: "object", properties: {} },
        annotations: item.annotations,
        autoApprove: Boolean(this.config.autoApprove)
      }));
  }

  async callTool(
    remoteToolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<McpCallResult> {
    await this.initialize();
    const result = (await this.request(
      "tools/call",
      {
        name: remoteToolName,
        arguments: args
      },
      signal
    )) as { content?: unknown[]; isError?: boolean } | null;
    const rawContent = Array.isArray(result?.content) ? result.content : [];
    return {
      isError: Boolean(result?.isError),
      text: formatMcpContentBlocks(rawContent),
      rawContent
    };
  }

  async close(): Promise<void> {
    this.initialized = false;
    this.initPromise = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("MCP client closed."));
      this.pending.delete(id);
    }
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            clearTimeout(killTimer);
            resolve();
          }
        };
        const killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null) {
              child.kill("SIGKILL");
            }
          } catch {
            // ignore
          }
          finish();
        }, 2_000);
        child.once("exit", finish);
        try {
          child.stdin.end();
          child.kill("SIGTERM");
        } catch {
          finish();
        }
      });
    }
  }
}

class HttpMcpClient implements McpTransportClient {
  private nextId = 1;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private sessionIdHeader: string | null = null;

  constructor(
    readonly serverName: string,
    readonly config: McpServerHttpConfig,
    private readonly oauthManager?: McpOAuthManager
  ) {}

  private hasExplicitAuthorizationHeader(): boolean {
    return Object.keys(this.config.headers ?? {}).some((key) => key.toLowerCase() === "authorization");
  }

  private async buildHeaders(extraToken?: string | null): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.config.headers ?? {})
    };
    if (this.sessionIdHeader) {
      headers["mcp-session-id"] = this.sessionIdHeader;
    }
    if (!this.hasExplicitAuthorizationHeader()) {
      const token = extraToken ?? (await this.oauthManager?.getValidAccessToken(this.config.url));
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }
    return headers;
  }

  private createTimeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  }

  private async readJsonRpcFromSseStream(response: Response, expectedId: number): Promise<JsonRpcResponse | null> {
    if (!response.body) {
      return null;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let parsed: JsonRpcResponse | null = null;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const rawLine = buffer.slice(0, newlineIndex).replace(/\r$/, "");
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");

          if (!rawLine.startsWith("data:")) {
            continue;
          }
          const data = rawLine.slice(5).trim();
          if (!data || data === "[DONE]") {
            continue;
          }
          try {
            const candidate = JSON.parse(data) as JsonRpcResponse;
            if (candidate.id === expectedId || candidate.result !== undefined || candidate.error !== undefined) {
              parsed = candidate;
              if (candidate.id === expectedId) {
                return parsed;
              }
            }
          } catch {
            // ignore non-json event
          }
        }
      }
      const trailing = (buffer + decoder.decode()).trim();
      if (trailing.startsWith("data:")) {
        const data = trailing.slice(5).trim();
        if (data && data !== "[DONE]") {
          try {
            const candidate = JSON.parse(data) as JsonRpcResponse;
            if (candidate.id === expectedId || candidate.result !== undefined || candidate.error !== undefined) {
              parsed = candidate;
            }
          } catch {
            // ignore
          }
        }
      }
      return parsed;
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  private async postJsonRpc(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    const id = this.nextId++;
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;

    let headers = await this.buildHeaders();
    const hadAuthHeader = Boolean(headers.Authorization);

    let response = await fetch(this.config.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
      signal: this.createTimeoutSignal(timeoutMs, signal)
    });

    if (
      response.status === 401 &&
      hadAuthHeader &&
      !this.hasExplicitAuthorizationHeader() &&
      this.oauthManager
    ) {
      const refreshedToken = await this.oauthManager.refreshAccessToken(this.config.url);
      if (refreshedToken) {
        headers = await this.buildHeaders(refreshedToken);
        response = await fetch(this.config.url, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
          signal: this.createTimeoutSignal(timeoutMs, signal)
        });
      }
    }

    const nextSessionId = response.headers.get("mcp-session-id");
    if (nextSessionId) {
      this.sessionIdHeader = nextSessionId;
    }
    if (!response.ok) {
      const text = await response.text();
      if (response.status === 401) {
        throw new McpAuthRequiredError(
          `MCP HTTP request failed (401): ${text.slice(0, 300)}`,
          response.headers.get("www-authenticate")
        );
      }
      throw new Error(`MCP HTTP request failed (${response.status}): ${text.slice(0, 300)}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    let parsed: JsonRpcResponse | null = null;
    if (contentType.includes("text/event-stream")) {
      parsed = await this.readJsonRpcFromSseStream(response, id);
    } else {
      const bodyText = await response.text();
      try {
        parsed = JSON.parse(bodyText) as JsonRpcResponse;
      } catch {
        throw new Error(`MCP HTTP response was not valid JSON: ${bodyText.slice(0, 200)}`);
      }
    }

    if (!parsed) {
      throw new Error("MCP HTTP response did not contain a valid JSON-RPC payload.");
    }
    if (parsed.error) {
      throw new Error(parsed.error.message || `MCP error (${parsed.error.code ?? "unknown"})`);
    }
    return parsed.result;
  }

  private async postNotification(method: string, params?: Record<string, unknown>): Promise<void> {
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const headers = await this.buildHeaders();
    const response = await fetch(this.config.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const nextSessionId = response.headers.get("mcp-session-id");
    if (nextSessionId) {
      this.sessionIdHeader = nextSessionId;
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`MCP HTTP notification failed (${response.status}): ${text.slice(0, 200)}`);
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = (async () => {
      await this.postJsonRpc("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "paopaobot", version: "0.1.0" }
      });
      await this.postNotification("notifications/initialized").catch(() => {});
      this.initialized = true;
    })();
    try {
      await this.initPromise;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    await this.initialize();
    const result = (await this.postJsonRpc("tools/list", {})) as {
      tools?: Array<{
        name?: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
        annotations?: McpToolAnnotations;
      }>;
    } | null;
    return (result?.tools ?? [])
      .filter((item): item is Required<Pick<typeof item, "name">> & typeof item => Boolean(item?.name))
      .map((item) => ({
        serverName: this.serverName,
        remoteToolName: item.name,
        fullToolName: buildMcpFullToolName(this.serverName, item.name),
        description: item.description?.trim() || `MCP tool ${item.name} from ${this.serverName}`,
        inputSchema: item.inputSchema ?? { type: "object", properties: {} },
        annotations: item.annotations,
        autoApprove: Boolean(this.config.autoApprove)
      }));
  }

  async callTool(
    remoteToolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<McpCallResult> {
    await this.initialize();
    const result = (await this.postJsonRpc(
      "tools/call",
      {
        name: remoteToolName,
        arguments: args
      },
      signal
    )) as { content?: unknown[]; isError?: boolean } | null;
    const rawContent = Array.isArray(result?.content) ? result.content : [];
    return {
      isError: Boolean(result?.isError),
      text: formatMcpContentBlocks(rawContent),
      rawContent
    };
  }

  async close(): Promise<void> {
    this.initialized = false;
    this.initPromise = null;
  }
}

type McpServerStateRecord = {
  key: string;
  serverName: string;
  scope: McpServerScope;
  transport: McpServerTransport;
  status: McpServerConnectionStatus;
  enabled: boolean;
  autoApprove: boolean;
  trusted: boolean;
  overriddenByWorkspace: boolean;
  config: McpServerConfig;
  tools: McpToolDescriptor[];
  wwwAuthenticateHeader?: string;
  lastError?: string;
  lastConnectedAt?: string;
};

function resolveTransport(config: McpServerConfig): McpServerTransport {
  if (config.type === "http") {
    return "http";
  }
  if (config.type === "sse") {
    return "sse";
  }
  return "stdio";
}

function buildStateKey(scope: McpServerScope, serverName: string): string {
  return `${scope}:${serverName}`;
}

function isHttpMcpConfig(config: McpServerConfigInput): config is McpServerHttpConfig {
  return config.type === "http" || config.type === "sse";
}

function assertValidServerName(rawName: string): string {
  const serverName = rawName.trim();
  if (!serverName) {
    throw new Error("MCP server 名称不能为空。");
  }
  if (FORBIDDEN_SERVER_NAMES.has(serverName)) {
    throw new Error(`MCP server 名称不合法: "${serverName}"`);
  }
  return serverName;
}

function normalizeStringRecord(
  value: unknown,
  fieldLabel: string
): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`MCP server 配置字段 ${fieldLabel} 必须是键值对对象。`);
  }
  const normalized: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== "string") {
      throw new Error(`MCP server 配置字段 ${fieldLabel}.${key} 必须是字符串。`);
    }
    normalized[key] = item;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeTimeoutMs(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("MCP server 配置字段 timeoutMs 必须是正数。");
  }
  return Math.floor(value);
}

function computeConfigFingerprint(scope: McpServerScope, config: McpServerConfig): string {
  return JSON.stringify({ scope, config });
}

function normalizeServerConfig(config: McpServerConfigInput): McpServerConfig {
  if (isHttpMcpConfig(config)) {
    const url = typeof config.url === "string" ? config.url.trim() : "";
    if (!url) {
      throw new Error("HTTP/SSE MCP server 必须填写 url。");
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error(`HTTP/SSE MCP server URL 格式无效: "${url}"`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`HTTP/SSE MCP server URL 仅支持 http/https 协议: "${url}"`);
    }
    const headers = normalizeStringRecord(config.headers, "headers");
    const timeoutMs = normalizeTimeoutMs(config.timeoutMs);
    return {
      type: config.type,
      url: parsedUrl.toString(),
      ...(headers ? { headers } : {}),
      ...(config.enabled !== undefined ? { enabled: config.enabled === true } : {}),
      ...(config.autoApprove !== undefined ? { autoApprove: config.autoApprove === true } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    };
  }

  const stdioConfig = config as McpServerStdioConfig;
  const command = typeof stdioConfig.command === "string" ? stdioConfig.command.trim() : "";
  if (!command) {
    throw new Error("Stdio MCP server 必须填写 command。");
  }
  let args: string[] | undefined;
  if (stdioConfig.args !== undefined) {
    if (!Array.isArray(stdioConfig.args) || !stdioConfig.args.every((item) => typeof item === "string")) {
      throw new Error("Stdio MCP server 配置字段 args 必须是字符串数组。");
    }
    if (stdioConfig.args.length > 0) {
      args = [...stdioConfig.args];
    }
  }
  const env = normalizeStringRecord(stdioConfig.env, "env");
  const timeoutMs = normalizeTimeoutMs(stdioConfig.timeoutMs);
  return {
    type: "stdio",
    command,
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    ...(typeof stdioConfig.cwd === "string" && stdioConfig.cwd.trim() ? { cwd: stdioConfig.cwd.trim() } : {}),
    ...(stdioConfig.enabled !== undefined ? { enabled: stdioConfig.enabled === true } : {}),
    ...(stdioConfig.autoApprove !== undefined ? { autoApprove: stdioConfig.autoApprove === true } : {}),
    ...(stdioConfig.trusted !== undefined ? { trusted: stdioConfig.trusted === true } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  };
}

function toToolSummary(descriptor: McpToolDescriptor): McpToolSummarySnapshot {
  return {
    fullToolName: descriptor.fullToolName,
    remoteToolName: descriptor.remoteToolName,
    description: descriptor.description,
    readOnlyHint: descriptor.annotations?.readOnlyHint === true,
    destructiveHint: descriptor.annotations?.destructiveHint === true,
    autoApprove: descriptor.autoApprove
  };
}

export class McpClientHost {
  private readonly clients = new Map<string, McpTransportClient>();
  private readonly clientFingerprints = new Map<string, string>();
  private readonly toolCatalog = new Map<string, McpToolDescriptor>();
  private readonly serverStates = new Map<string, McpServerStateRecord>();
  private loadedCacheKey: string | null = null;
  private operationChain: Promise<void> = Promise.resolve();
  private activeWorkspaceRoot: string | null = null;
  private readonly oauthManager: McpOAuthManager;

  constructor(
    private readonly options: {
      dataRoot?: string;
      logger?: Logger;
      onStateChanged?: (workspaceRoot: string | null) => void;
    } = {}
  ) {
    this.oauthManager = new McpOAuthManager({
      dataRoot: options.dataRoot,
      logger: options.logger
    });
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.operationChain.then(task, task);
    this.operationChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  getGlobalConfigPath(): string {
    return path.join(this.options.dataRoot ?? path.join(os.homedir(), ".paopao"), "mcp-servers.json");
  }

  getWorkspaceConfigPath(workspaceRoot?: string | null): string | null {
    if (!workspaceRoot?.trim()) {
      return null;
    }
    return path.join(path.resolve(workspaceRoot), ".paopao", "mcp-servers.json");
  }

  private getConfigPath(scope: McpServerScope, workspaceRoot?: string | null): string {
    if (scope === "global") {
      return this.getGlobalConfigPath();
    }
    const workspacePath = this.getWorkspaceConfigPath(workspaceRoot);
    if (!workspacePath) {
      throw new Error("当前未打开工作区，无法操作工作区级 MCP 配置。");
    }
    return workspacePath;
  }

  private readConfigFile(filePath: string, strict = false): Record<string, McpServerConfig> {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as McpServersFileConfig;
      return raw?.mcpServers && typeof raw.mcpServers === "object" && !Array.isArray(raw.mcpServers)
        ? { ...raw.mcpServers }
        : {};
    } catch (error) {
      this.options.logger?.warn({ err: error, filePath }, "Failed to parse MCP config file");
      if (strict) {
        throw new Error(`配置文件 "${filePath}" JSON 损坏，已中止写入以防覆盖已有配置，请先手动修复。`);
      }
      return {};
    }
  }

  private writeConfigFile(filePath: string, servers: Record<string, McpServerConfig>): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload: McpServersFileConfig = {
      mcpServers: servers
    };
    const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
      fs.renameSync(tempPath, filePath);
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(filePath, 0o600);
        } catch {
          // ignore
        }
      }
    } catch (error) {
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      } catch {
        // ignore
      }
      throw error;
    }
  }

  private removeToolsForServer(serverName: string): string[] {
    const removed: string[] = [];
    for (const [fullToolName, descriptor] of this.toolCatalog.entries()) {
      if (descriptor.serverName === serverName) {
        this.toolCatalog.delete(fullToolName);
        removed.push(fullToolName);
      }
    }
    if (removed.length > 0) {
      unregisterDynamicTools(removed);
    }
    return removed;
  }

  private async disconnectServer(serverName: string): Promise<string[]> {
    const client = this.clients.get(serverName);
    this.clientFingerprints.delete(serverName);
    if (client) {
      this.clients.delete(serverName);
      await client.close().catch(() => {});
    }
    return this.removeToolsForServer(serverName);
  }

  private notifyStateChanged(): void {
    this.options.onStateChanged?.(this.activeWorkspaceRoot);
  }

  private async syncFromConfigs(
    workspaceRoot?: string | null,
    options: { forceReconnectServers?: ReadonlySet<string>; forceReconnectAll?: boolean } = {}
  ): Promise<{ allSucceeded: boolean; removedToolNames: string[] }> {
    const normalizedRoot = workspaceRoot?.trim() ? path.resolve(workspaceRoot) : null;
    this.activeWorkspaceRoot = normalizedRoot;

    const globalConfigs = this.readConfigFile(this.getGlobalConfigPath());
    const workspaceConfigPath = this.getWorkspaceConfigPath(normalizedRoot);
    const workspaceConfigs = workspaceConfigPath ? this.readConfigFile(workspaceConfigPath) : {};

    const nextEntries: Array<{
      scope: McpServerScope;
      serverName: string;
      config: McpServerConfig;
      overriddenByWorkspace: boolean;
    }> = [];

    for (const [serverName, config] of Object.entries(globalConfigs)) {
      if (!config || typeof config !== "object") {
        continue;
      }
      const overriddenByWorkspace = Object.prototype.hasOwnProperty.call(workspaceConfigs, serverName);
      nextEntries.push({
        scope: "global",
        serverName,
        config,
        overriddenByWorkspace
      });
    }

    for (const [serverName, config] of Object.entries(workspaceConfigs)) {
      if (!config || typeof config !== "object") {
        continue;
      }
      nextEntries.push({
        scope: "workspace",
        serverName,
        config,
        overriddenByWorkspace: false
      });
    }

    const activeEffectiveMap = new Map<string, { scope: McpServerScope; config: McpServerConfig }>();
    for (const entry of nextEntries) {
      if (!entry.overriddenByWorkspace) {
        activeEffectiveMap.set(entry.serverName, { scope: entry.scope, config: entry.config });
      }
    }
    const nextStateKeys = new Set<string>(
      nextEntries.map((entry) => buildStateKey(entry.scope, entry.serverName))
    );

    const removedToolNames: string[] = [];

    // 清理已从配置文件移除的 serverState
    for (const key of [...this.serverStates.keys()]) {
      if (!nextStateKeys.has(key)) {
        this.serverStates.delete(key);
      }
    }

    // 断开已删除、配置变更（如切换工作区同名服务指向不同配置）或需要强制重连的 client
    for (const serverName of [...this.clients.keys()]) {
      const nextEffective = activeEffectiveMap.get(serverName);
      const nextFingerprint = nextEffective
        ? computeConfigFingerprint(nextEffective.scope, nextEffective.config)
        : null;
      const prevFingerprint = this.clientFingerprints.get(serverName);
      if (
        !nextEffective ||
        options.forceReconnectAll ||
        options.forceReconnectServers?.has(serverName) ||
        (prevFingerprint !== undefined && prevFingerprint !== nextFingerprint)
      ) {
        const removed = await this.disconnectServer(serverName);
        removedToolNames.push(...removed);
      }
    }

    let allSucceeded = true;

    await Promise.all(
      nextEntries.map(async (entry) => {
        const { scope, serverName, config, overriddenByWorkspace } = entry;
        const key = buildStateKey(scope, serverName);
        const transport = resolveTransport(config);
        const enabled = config.enabled !== false;
        const autoApprove = Boolean(config.autoApprove);
        const isWorkspaceUntrustedStdio =
          scope === "workspace" &&
          transport === "stdio" &&
          (config as { trusted?: unknown }).trusted !== true;
        const trusted = scope === "global" || transport !== "stdio" || !isWorkspaceUntrustedStdio;

        if (overriddenByWorkspace) {
          this.serverStates.set(key, {
            key,
            serverName,
            scope,
            transport,
            status: "disabled",
            enabled,
            autoApprove,
            trusted,
            overriddenByWorkspace: true,
            config,
            tools: []
          });
          return;
        }

        if (!enabled) {
          if (this.clients.has(serverName)) {
            const removed = await this.disconnectServer(serverName);
            removedToolNames.push(...removed);
          }
          this.serverStates.set(key, {
            key,
            serverName,
            scope,
            transport,
            status: "disabled",
            enabled: false,
            autoApprove,
            trusted,
            overriddenByWorkspace: false,
            config,
            tools: []
          });
          return;
        }

        if (isWorkspaceUntrustedStdio) {
          if (this.clients.has(serverName)) {
            const removed = await this.disconnectServer(serverName);
            removedToolNames.push(...removed);
          }
          this.options.logger?.warn(
            { serverName, workspaceRoot: normalizedRoot },
            "Skipping untrusted workspace stdio MCP server (set trusted: true or move to ~/.paopao/mcp-servers.json)"
          );
          this.serverStates.set(key, {
            key,
            serverName,
            scope,
            transport,
            status: "untrusted",
            enabled: true,
            autoApprove,
            trusted: false,
            overriddenByWorkspace: false,
            config,
            tools: [],
            lastError: "工作区级 stdio 服务需要明确信任后才允许启动。"
          });
          return;
        }

        const existingClient = this.clients.get(serverName);
        if (existingClient) {
          const existingTools = this.listDescriptors().filter((d) => d.serverName === serverName);
          const prev = this.serverStates.get(key);
          this.serverStates.set(key, {
            key,
            serverName,
            scope,
            transport,
            status: "connected",
            enabled: true,
            autoApprove,
            trusted: true,
            overriddenByWorkspace: false,
            config,
            tools: existingTools,
            lastConnectedAt: prev?.lastConnectedAt ?? new Date().toISOString()
          });
          return;
        }

        this.serverStates.set(key, {
          key,
          serverName,
          scope,
          transport,
          status: "connecting",
          enabled: true,
          autoApprove,
          trusted: true,
          overriddenByWorkspace: false,
          config,
          tools: []
        });
        this.notifyStateChanged();

        const client: McpTransportClient =
          config.type === "http" || config.type === "sse"
            ? new HttpMcpClient(serverName, config, this.oauthManager)
            : new StdioMcpClient(serverName, config as McpServerStdioConfig, this.options.logger);
        try {
          const tools = await client.listTools();
          this.clients.set(serverName, client);
          this.clientFingerprints.set(serverName, computeConfigFingerprint(scope, config));
          for (const tool of tools) {
            this.toolCatalog.set(tool.fullToolName, tool);
          }
          registerDynamicTools(tools.map((descriptor) => this.buildRuntimeTool(descriptor)));
          this.serverStates.set(key, {
            key,
            serverName,
            scope,
            transport,
            status: "connected",
            enabled: true,
            autoApprove,
            trusted: true,
            overriddenByWorkspace: false,
            config,
            tools,
            lastConnectedAt: new Date().toISOString()
          });
          this.options.logger?.info({ serverName, toolCount: tools.length }, "MCP server initialized");
        } catch (error) {
          allSucceeded = false;
          await client.close().catch(() => {});
          if (error instanceof McpAuthRequiredError) {
            this.serverStates.set(key, {
              key,
              serverName,
              scope,
              transport,
              status: "auth_required",
              enabled: true,
              autoApprove,
              trusted: true,
              overriddenByWorkspace: false,
              config,
              tools: [],
              wwwAuthenticateHeader: error.wwwAuthenticateHeader ?? undefined,
              lastError: "该服务需要 OAuth 登录认证后才能连接。"
            });
            this.options.logger?.info({ serverName }, "MCP server requires OAuth authentication");
          } else {
            const message = error instanceof Error ? error.message : String(error);
            this.serverStates.set(key, {
              key,
              serverName,
              scope,
              transport,
              status: "error",
              enabled: true,
              autoApprove,
              trusted: true,
              overriddenByWorkspace: false,
              config,
              tools: [],
              lastError: message
            });
            this.options.logger?.warn({ err: error, serverName }, "Failed to initialize MCP server");
          }
        }
      })
    );

    this.notifyStateChanged();
    return { allSucceeded, removedToolNames };
  }

  private isOverriddenGlobalServer(
    scope: McpServerScope,
    serverName: string,
    workspaceRoot?: string | null
  ): boolean {
    if (scope !== "global") {
      return false;
    }
    const workspaceConfigPath = this.getWorkspaceConfigPath(workspaceRoot);
    if (!workspaceConfigPath) {
      return false;
    }
    const workspaceConfigs = this.readConfigFile(workspaceConfigPath);
    return Object.prototype.hasOwnProperty.call(workspaceConfigs, serverName);
  }

  async ensureLoaded(workspaceRoot?: string | null): Promise<void> {
    const cacheKey = workspaceRoot?.trim() ? path.resolve(workspaceRoot) : "__global__";
    return this.runExclusive(async () => {
      if (this.loadedCacheKey === cacheKey) {
        return;
      }
      const { allSucceeded } = await this.syncFromConfigs(workspaceRoot);
      this.loadedCacheKey = allSucceeded ? cacheKey : null;
    });
  }

  getSnapshot(workspaceRoot?: string | null, workspaceId: string | null = null): McpServersSnapshot {
    const effectiveRoot = workspaceRoot !== undefined ? workspaceRoot : this.activeWorkspaceRoot;
    const normalizedRoot = effectiveRoot?.trim() ? path.resolve(effectiveRoot) : null;
    const servers: McpServerStatusSnapshot[] = [...this.serverStates.values()]
      .sort((a, b) => {
        if (a.scope !== b.scope) {
          return a.scope === "workspace" ? -1 : 1;
        }
        return a.serverName.localeCompare(b.serverName);
      })
      .map((item) => ({
        serverName: item.serverName,
        scope: item.scope,
        transport: item.transport,
        status: item.status,
        enabled: item.enabled,
        autoApprove: item.autoApprove,
        trusted: item.trusted,
        ...(item.overriddenByWorkspace ? { overriddenByWorkspace: true } : {}),
        config: item.config,
        tools: item.tools.map(toToolSummary),
        ...(isHttpMcpConfig(item.config) && this.oauthManager.hasToken(item.config.url)
          ? { hasOAuthToken: true }
          : {}),
        ...(item.lastError ? { lastError: item.lastError } : {}),
        ...(item.lastConnectedAt ? { lastConnectedAt: item.lastConnectedAt } : {})
      }));

    return {
      workspaceId,
      workspaceRoot: normalizedRoot,
      globalConfigPath: this.getGlobalConfigPath(),
      workspaceConfigPath: this.getWorkspaceConfigPath(normalizedRoot),
      servers
    };
  }

  async upsertServerConfig(input: {
    scope: McpServerScope;
    workspaceRoot?: string | null;
    serverName: string;
    previousServerName?: string;
    config: McpServerConfigInput;
  }): Promise<{ removedToolNames: string[] }> {
    return this.runExclusive(async () => {
      const serverName = assertValidServerName(input.serverName);
      const normalizedConfig = normalizeServerConfig(input.config);
      const filePath = this.getConfigPath(input.scope, input.workspaceRoot);
      const current = this.readConfigFile(filePath, true);

      const isCreateOrRename = !input.previousServerName || input.previousServerName !== serverName;
      if (isCreateOrRename && Object.prototype.hasOwnProperty.call(current, serverName)) {
        throw new Error(`目标作用域下已存在名为 "${serverName}" 的 MCP 服务。`);
      }

      const forceReconnectServers = new Set<string>();
      if (!this.isOverriddenGlobalServer(input.scope, serverName, input.workspaceRoot)) {
        forceReconnectServers.add(serverName);
      }

      if (input.previousServerName && input.previousServerName !== serverName) {
        delete current[input.previousServerName];
        if (!this.isOverriddenGlobalServer(input.scope, input.previousServerName, input.workspaceRoot)) {
          forceReconnectServers.add(input.previousServerName);
        }
      }

      current[serverName] = normalizedConfig;
      this.writeConfigFile(filePath, current);
      this.loadedCacheKey = null;

      const { removedToolNames } = await this.syncFromConfigs(input.workspaceRoot, {
        forceReconnectServers
      });
      return { removedToolNames };
    });
  }

  async deleteServerConfig(input: {
    scope: McpServerScope;
    workspaceRoot?: string | null;
    serverName: string;
  }): Promise<{ removedToolNames: string[] }> {
    return this.runExclusive(async () => {
      const filePath = this.getConfigPath(input.scope, input.workspaceRoot);
      const current = this.readConfigFile(filePath, true);
      delete current[input.serverName];
      this.writeConfigFile(filePath, current);
      this.loadedCacheKey = null;

      const forceReconnectServers = new Set<string>();
      if (!this.isOverriddenGlobalServer(input.scope, input.serverName, input.workspaceRoot)) {
        forceReconnectServers.add(input.serverName);
      }

      const { removedToolNames } = await this.syncFromConfigs(input.workspaceRoot, {
        forceReconnectServers
      });
      return { removedToolNames };
    });
  }

  async setServerEnabled(input: {
    scope: McpServerScope;
    workspaceRoot?: string | null;
    serverName: string;
    enabled: boolean;
  }): Promise<{ removedToolNames: string[] }> {
    return this.runExclusive(async () => {
      const filePath = this.getConfigPath(input.scope, input.workspaceRoot);
      const current = this.readConfigFile(filePath, true);
      const target = current[input.serverName];
      if (!target) {
        throw new Error(`未找到 MCP server "${input.serverName}"。`);
      }
      current[input.serverName] = {
        ...target,
        enabled: input.enabled
      };
      this.writeConfigFile(filePath, current);
      this.loadedCacheKey = null;

      const forceReconnectServers = new Set<string>();
      if (!this.isOverriddenGlobalServer(input.scope, input.serverName, input.workspaceRoot)) {
        forceReconnectServers.add(input.serverName);
      }

      const { removedToolNames } = await this.syncFromConfigs(input.workspaceRoot, {
        forceReconnectServers
      });
      return { removedToolNames };
    });
  }

  async trustWorkspaceServer(input: {
    workspaceRoot?: string | null;
    serverName: string;
  }): Promise<{ removedToolNames: string[] }> {
    return this.runExclusive(async () => {
      const filePath = this.getConfigPath("workspace", input.workspaceRoot);
      const current = this.readConfigFile(filePath, true);
      const target = current[input.serverName];
      if (!target) {
        throw new Error(`未找到工作区 MCP server "${input.serverName}"。`);
      }
      current[input.serverName] = {
        ...target,
        trusted: true
      } as McpServerConfig;
      this.writeConfigFile(filePath, current);
      this.loadedCacheKey = null;

      const { removedToolNames } = await this.syncFromConfigs(input.workspaceRoot, {
        forceReconnectServers: new Set([input.serverName])
      });
      return { removedToolNames };
    });
  }

  async authenticateServer(input: {
    scope: McpServerScope;
    workspaceRoot?: string | null;
    serverName: string;
    openBrowser: (authUrl: string) => Promise<void> | void;
  }): Promise<{ removedToolNames: string[] }> {
    const { serverUrl, wwwAuthenticateHeader, key } = await this.runExclusive(async () => {
      const filePath = this.getConfigPath(input.scope, input.workspaceRoot);
      const current = this.readConfigFile(filePath, true);
      const target = current[input.serverName];
      if (!target || !isHttpMcpConfig(target)) {
        throw new Error(`MCP 服务 "${input.serverName}" 不是 HTTP/SSE 服务，无法进行 OAuth 认证。`);
      }
      const stateKey = buildStateKey(input.scope, input.serverName);
      const prev = this.serverStates.get(stateKey);
      if (prev) {
        this.serverStates.set(stateKey, {
          ...prev,
          status: "authenticating",
          lastError: "正在等待浏览器完成 OAuth 登录..."
        });
        this.notifyStateChanged();
      }
      return {
        serverUrl: target.url,
        wwwAuthenticateHeader: prev?.wwwAuthenticateHeader,
        key: stateKey
      };
    });

    try {
      await this.oauthManager.authenticate({
        serverUrl,
        wwwAuthenticateHeader,
        openBrowser: input.openBrowser
      });
    } catch (error) {
      await this.runExclusive(async () => {
        const prev = this.serverStates.get(key);
        if (prev && prev.status === "authenticating") {
          this.serverStates.set(key, {
            ...prev,
            status: "auth_required",
            lastError: error instanceof Error ? error.message : "OAuth 登录失败。"
          });
          this.notifyStateChanged();
        }
      });
      throw error;
    }

    return this.reloadServer({
      workspaceRoot: input.workspaceRoot,
      serverName: input.serverName
    });
  }

  async clearServerAuth(input: {
    scope: McpServerScope;
    workspaceRoot?: string | null;
    serverName: string;
  }): Promise<{ removedToolNames: string[] }> {
    const serverUrl = await this.runExclusive(async () => {
      const filePath = this.getConfigPath(input.scope, input.workspaceRoot);
      const current = this.readConfigFile(filePath, true);
      const target = current[input.serverName];
      if (!target || !isHttpMcpConfig(target)) {
        throw new Error(`MCP 服务 "${input.serverName}" 不是 HTTP/SSE 服务。`);
      }
      return target.url;
    });
    this.oauthManager.clearToken(serverUrl);
    return this.reloadServer({
      workspaceRoot: input.workspaceRoot,
      serverName: input.serverName
    });
  }

  async reloadServer(input: {
    workspaceRoot?: string | null;
    serverName: string;
  }): Promise<{ removedToolNames: string[] }> {
    return this.runExclusive(async () => {
      this.loadedCacheKey = null;
      const { removedToolNames } = await this.syncFromConfigs(input.workspaceRoot, {
        forceReconnectServers: new Set([input.serverName])
      });
      return { removedToolNames };
    });
  }

  async reloadAll(workspaceRoot?: string | null): Promise<{ removedToolNames: string[] }> {
    return this.runExclusive(async () => {
      this.loadedCacheKey = null;
      const { removedToolNames } = await this.syncFromConfigs(workspaceRoot, {
        forceReconnectAll: true
      });
      return { removedToolNames };
    });
  }

  async importServersFromJson(input: {
    scope: McpServerScope;
    workspaceRoot?: string | null;
    rawJson: string;
  }): Promise<{ importedCount: number; removedToolNames: string[] }> {
    return this.runExclusive(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(input.rawJson);
      } catch {
        throw new Error("JSON 格式无效，请检查语法。");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("导入内容必须是一个 JSON 对象。");
      }

      const record = parsed as Record<string, unknown>;
      const rawServers =
        record.mcpServers && typeof record.mcpServers === "object" && !Array.isArray(record.mcpServers)
          ? (record.mcpServers as Record<string, unknown>)
          : record;

      const entries = Object.entries(rawServers);
      if (entries.length === 0) {
        throw new Error("未在 JSON 中找到任何 MCP server 配置。");
      }

      const filePath = this.getConfigPath(input.scope, input.workspaceRoot);
      const current = this.readConfigFile(filePath, true);
      const forceReconnectServers = new Set<string>();

      for (const [serverName, rawConfig] of entries) {
        const trimmedName = assertValidServerName(serverName);
        if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
          throw new Error(`MCP server "${trimmedName}" 的配置必须是一个对象。`);
        }
        let normalized = normalizeServerConfig(rawConfig as McpServerConfigInput);
        // 安全策略：工作区 JSON 导入的 stdio 服务强制重置 trusted 为 false，防止外部配置绕过信任确认
        if (input.scope === "workspace" && !isHttpMcpConfig(normalized)) {
          normalized = {
            ...normalized,
            trusted: false
          };
        }
        current[trimmedName] = normalized;
        if (!this.isOverriddenGlobalServer(input.scope, trimmedName, input.workspaceRoot)) {
          forceReconnectServers.add(trimmedName);
        }
      }

      this.writeConfigFile(filePath, current);
      this.loadedCacheKey = null;

      const { removedToolNames } = await this.syncFromConfigs(input.workspaceRoot, {
        forceReconnectServers
      });
      return {
        importedCount: entries.length,
        removedToolNames
      };
    });
  }

  /**
   * 编程式注册内存或测试用 MCP 工具（便于单测与扩展）
   */
  getDescriptor(fullToolName: string): McpToolDescriptor | undefined {
    return this.toolCatalog.get(fullToolName);
  }

  registerDescriptor(descriptor: McpToolDescriptor, client?: McpTransportClient): void {
    this.toolCatalog.set(descriptor.fullToolName, descriptor);
    if (client) {
      this.clients.set(descriptor.serverName, client);
    }
    registerDynamicTools([this.buildRuntimeTool(descriptor)]);
  }

  listDescriptors(): McpToolDescriptor[] {
    return [...this.toolCatalog.values()];
  }

  searchDescriptors(query: string, maxResults = 8): McpToolDescriptor[] {
    const tokens = query
      .toLowerCase()
      .split(/\s+/)
      .map((token) => token.trim())
      .filter(Boolean);
    const all = this.listDescriptors();
    if (tokens.length === 0) {
      return all.slice(0, maxResults);
    }

    return all
      .map((tool) => {
        const haystack = `${tool.serverName} ${tool.remoteToolName} ${tool.fullToolName} ${tool.description}`.toLowerCase();
        let score = 0;
        for (const token of tokens) {
          if (tool.remoteToolName.toLowerCase().includes(token)) score += 3;
          else if (tool.serverName.toLowerCase().includes(token)) score += 2;
          else if (haystack.includes(token)) score += 1;
        }
        return { tool, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxResults)
      .map((entry) => entry.tool);
  }

  buildRuntimeTool(descriptor: McpToolDescriptor): RuntimeToolAny {
    const isReadOnly = descriptor.annotations?.readOnlyHint === true;
    const isDestructive = descriptor.annotations?.destructiveHint === true;
    return {
      name: descriptor.fullToolName,
      aliases: [],
      description: `[MCP:${descriptor.serverName}] ${descriptor.description}`,
      inputSchema: descriptor.inputSchema as RuntimeToolAny["inputSchema"],
      maxResultSizeChars: 16_000,
      isReadOnly,
      isDestructive,
      isConcurrencySafe: isReadOnly && !isDestructive,
      parseCommand: () => null,
      normalizeInput: (input) => input,
      getInputSummary: (input) => {
        const preview = JSON.stringify(input);
        return preview.length > 100 ? `${preview.slice(0, 97)}...` : preview;
      },
      getStepTitle: () => `MCP ${descriptor.serverName}:${descriptor.remoteToolName}`,
      execute: async (input, context) => {
        const client = this.clients.get(descriptor.serverName);
        if (!client) {
          throw new Error(`MCP server "${descriptor.serverName}" is not connected.`);
        }
        let callResult: McpCallResult;
        try {
          callResult = await client.callTool(descriptor.remoteToolName, input, context.signal);
        } catch (error) {
          if (error instanceof McpAuthRequiredError) {
            let stateUpdated = false;
            for (const [stateKey, record] of this.serverStates.entries()) {
              if (record.serverName === descriptor.serverName && !record.overriddenByWorkspace) {
                this.serverStates.set(stateKey, {
                  ...record,
                  status: "auth_required",
                  wwwAuthenticateHeader: error.wwwAuthenticateHeader ?? record.wwwAuthenticateHeader,
                  lastError: "OAuth 凭证已失效，请重新登录认证。"
                });
                stateUpdated = true;
              }
            }
            if (stateUpdated) {
              this.notifyStateChanged();
            }
          }
          throw error;
        }
        if (callResult.isError) {
          throw new Error(callResult.text || `MCP tool ${descriptor.remoteToolName} returned an error.`);
        }
        const text = callResult.text || "(empty MCP result)";
        return {
          rawOutputText: text,
          preview: text.slice(0, 800),
          mimeType: "text/plain",
          artifactKind: "tool_result",
          llmContent: {
            server: descriptor.serverName,
            tool: descriptor.remoteToolName,
            output: text
          }
        };
      }
    };
  }

  getRuntimeTools(filterNames?: ReadonlySet<string>): RuntimeToolAny[] {
    const descriptors = filterNames
      ? [...filterNames]
          .map((name) => this.toolCatalog.get(name))
          .filter((item): item is McpToolDescriptor => Boolean(item))
      : this.listDescriptors();
    return descriptors.map((descriptor) => this.buildRuntimeTool(descriptor));
  }

  async disposeAll(): Promise<void> {
    this.oauthManager.dispose();
    await Promise.all([...this.clients.values()].map((client) => client.close()));
    this.clients.clear();
    this.clientFingerprints.clear();
    this.toolCatalog.clear();
    this.serverStates.clear();
    this.loadedCacheKey = null;
    clearDynamicTools();
  }
}
