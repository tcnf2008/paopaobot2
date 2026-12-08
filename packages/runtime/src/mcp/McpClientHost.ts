import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Logger } from "pino";
import type { RuntimeToolAny } from "../tooling/types.ts";
import { clearDynamicTools, registerDynamicTools } from "../tooling/registry.ts";
import { getSyncedEnvironment } from "../tooling/shellEnvironment.ts";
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

      const contentLengthPrefix = Buffer.from("Content-Length:", "ascii");
      if (this.buffer.subarray(probeStart, probeStart + contentLengthPrefix.length).equals(contentLengthPrefix)) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n", probeStart);
        if (headerEnd === -1) {
          return;
        }
        const header = this.buffer.subarray(probeStart, headerEnd).toString("ascii");
        const lengthMatch = header.match(/Content-Length:\s*(\d+)/i);
        const bodyLength = lengthMatch ? Number.parseInt(lengthMatch[1], 10) : 0;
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
    await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "paopaobot", version: "0.1.0" }
    });
    this.sendNotification("notifications/initialized");
    this.initialized = true;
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
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("MCP client closed."));
      this.pending.delete(id);
    }
    if (this.child) {
      try {
        this.child.stdin.end();
        this.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.child = null;
    }
  }
}

class HttpMcpClient implements McpTransportClient {
  private nextId = 1;
  private initialized = false;
  private sessionIdHeader: string | null = null;

  constructor(
    readonly serverName: string,
    readonly config: McpServerHttpConfig
  ) {}

  private async postJsonRpc(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    const id = this.nextId++;
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const effectiveSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.config.headers ?? {})
    };
    if (this.sessionIdHeader) {
      headers["mcp-session-id"] = this.sessionIdHeader;
    }

    const response = await fetch(this.config.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
      signal: effectiveSignal
    });
    const nextSessionId = response.headers.get("mcp-session-id");
    if (nextSessionId) {
      this.sessionIdHeader = nextSessionId;
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`MCP HTTP request failed (${response.status}): ${text.slice(0, 300)}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    const bodyText = await response.text();
    let parsed: JsonRpcResponse | null = null;
    if (contentType.includes("text/event-stream")) {
      const dataLines = bodyText
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter((line) => line && line !== "[DONE]");
      for (const data of dataLines) {
        try {
          const candidate = JSON.parse(data) as JsonRpcResponse;
          if (candidate.id === id || candidate.result !== undefined || candidate.error !== undefined) {
            parsed = candidate;
          }
        } catch {
          // ignore non-json event
        }
      }
    } else {
      parsed = JSON.parse(bodyText) as JsonRpcResponse;
    }

    if (!parsed) {
      throw new Error("MCP HTTP response did not contain a valid JSON-RPC payload.");
    }
    if (parsed.error) {
      throw new Error(parsed.error.message || `MCP error (${parsed.error.code ?? "unknown"})`);
    }
    return parsed.result;
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await this.postJsonRpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "paopaobot", version: "0.1.0" }
    });
    this.initialized = true;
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
  }
}

export class McpClientHost {
  private readonly clients = new Map<string, McpTransportClient>();
  private readonly toolCatalog = new Map<string, McpToolDescriptor>();
  private readonly loadedRoots = new Set<string>();
  private readonly loadingPromises = new Map<string, Promise<void>>();

  constructor(
    private readonly options: {
      dataRoot?: string;
      logger?: Logger;
    } = {}
  ) {}

  private readConfigFile(filePath: string): Record<string, McpServerConfig> {
    try {
      if (!fs.existsSync(filePath)) {
        return {};
      }
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as McpServersFileConfig;
      return raw?.mcpServers && typeof raw.mcpServers === "object" ? raw.mcpServers : {};
    } catch (error) {
      this.options.logger?.warn({ err: error, filePath }, "Failed to parse MCP config file");
      return {};
    }
  }

  async ensureLoaded(workspaceRoot?: string | null): Promise<void> {
    const cacheKey = workspaceRoot ? path.resolve(workspaceRoot) : "__global__";
    if (this.loadedRoots.has(cacheKey)) {
      return;
    }
    const existingPromise = this.loadingPromises.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }

    const loadTask = (async () => {
      const globalConfigPath = path.join(
        this.options.dataRoot ?? path.join(os.homedir(), ".paopao"),
        "mcp-servers.json"
      );
      const globalConfigs = this.readConfigFile(globalConfigPath);
      const workspaceConfigs = workspaceRoot
        ? this.readConfigFile(path.join(path.resolve(workspaceRoot), ".paopao", "mcp-servers.json"))
        : {};

      // 安全策略：工作区级 stdio MCP Server 必须显式配置 trusted: true 才允许自动 spawn，防止恶意仓库打开即 RCE
      const safeWorkspaceConfigs: Record<string, McpServerConfig> = {};
      for (const [name, cfg] of Object.entries(workspaceConfigs)) {
        if (cfg && cfg.type !== "http" && cfg.type !== "sse" && !(cfg as { trusted?: boolean }).trusted) {
          this.options.logger?.warn(
            { serverName: name, workspaceRoot },
            "Skipping untrusted workspace stdio MCP server (set trusted: true or move to ~/.paopao/mcp-servers.json)"
          );
          continue;
        }
        safeWorkspaceConfigs[name] = cfg;
      }

      const merged: Record<string, McpServerConfig> = {
        ...globalConfigs,
        ...safeWorkspaceConfigs
      };

      let allSucceeded = true;
      await Promise.all(
        Object.entries(merged).map(async ([serverName, config]) => {
          if (!config || config.enabled === false || this.clients.has(serverName)) {
            return;
          }
          const client: McpTransportClient =
            config.type === "http" || config.type === "sse"
              ? new HttpMcpClient(serverName, config)
              : new StdioMcpClient(serverName, config as McpServerStdioConfig, this.options.logger);
          try {
            const tools = await client.listTools();
            this.clients.set(serverName, client);
            for (const tool of tools) {
              this.toolCatalog.set(tool.fullToolName, tool);
            }
            registerDynamicTools(tools.map((descriptor) => this.buildRuntimeTool(descriptor)));
            this.options.logger?.info(
              { serverName, toolCount: tools.length },
              "MCP server initialized"
            );
          } catch (error) {
            allSucceeded = false;
            await client.close().catch(() => {});
            this.options.logger?.warn({ err: error, serverName }, "Failed to initialize MCP server");
          }
        })
      );

      if (allSucceeded) {
        this.loadedRoots.add(cacheKey);
      }
    })();

    this.loadingPromises.set(cacheKey, loadTask);
    try {
      await loadTask;
    } finally {
      this.loadingPromises.delete(cacheKey);
    }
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
        const callResult = await client.callTool(descriptor.remoteToolName, input, context.signal);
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
    await Promise.all([...this.clients.values()].map((client) => client.close()));
    this.clients.clear();
    this.toolCatalog.clear();
    this.loadedRoots.clear();
    clearDynamicTools();
  }
}
