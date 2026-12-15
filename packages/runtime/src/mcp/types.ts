import type { RuntimeToolAny } from "../tooling/types.ts";

export type McpServerStdioConfig = {
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
  autoApprove?: boolean;
  trusted?: boolean;
  timeoutMs?: number;
};

export type McpServerHttpConfig = {
  type: "http" | "sse";
  url: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  autoApprove?: boolean;
  timeoutMs?: number;
};

export type McpServerConfig = McpServerStdioConfig | McpServerHttpConfig;

export type McpServersFileConfig = {
  mcpServers?: Record<string, McpServerConfig>;
};

export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
};

export type McpToolDescriptor = {
  serverName: string;
  remoteToolName: string;
  fullToolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  autoApprove: boolean;
};

export type McpCallResult = {
  isError: boolean;
  text: string;
  rawContent: unknown[];
};

export type McpDynamicToolSearchResult = {
  tools: McpToolDescriptor[];
  runtimeTools: RuntimeToolAny[];
};
