import { buildTool } from "../buildTool.ts";
import { coerceOptionalInteger, coerceRequiredString, truncatePreview } from "../common.ts";

type ToolSearchInput = {
  query: string;
  max_results?: number;
};

export const ToolSearchTool = buildTool({
  name: "ToolSearch",
  description:
    "按关键词搜索已配置的外部 MCP 工具并将其激活到当前会话。调用后匹配的 MCP 工具将在下一轮即可直接调用。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: {
        type: "string",
        description: "搜索关键词（如 'github', 'database', 'issue', 'postgres'）。"
      },
      max_results: {
        type: "integer",
        minimum: 1,
        maximum: 15,
        description: "最多返回并激活的工具数量，默认 6。"
      }
    },
    required: ["query"]
  },
  isReadOnly: true,
  isConcurrencySafe: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input): ToolSearchInput {
    const query = coerceRequiredString(input.query, "query");
    const maxResults = coerceOptionalInteger(input.max_results, "max_results");
    return {
      query,
      max_results: maxResults && maxResults > 0 ? Math.min(15, maxResults) : 6
    };
  },
  getInputSummary(input) {
    return `query="${input.query}"`;
  },
  getStepTitle() {
    return "Search dynamic tools";
  },
  async execute(input, context) {
    const results = (await context.searchDynamicTools?.(
      context.workspaceRoot,
      input.query,
      input.max_results ?? 6
    )) ?? [];

    if (results.length === 0) {
      const emptyText = `No dynamic MCP tools matched query "${input.query}".`;
      return {
        rawOutputText: emptyText,
        preview: emptyText,
        mimeType: "text/plain",
        llmContent: {
          query: input.query,
          activated_tools: []
        }
      };
    }

    const activatedNames = results.map((tool) => tool.fullToolName);
    if (context.sessionId) {
      context.activateDynamicTools?.(context.sessionId, activatedNames);
    }

    const rawOutputText = [
      `Activated ${results.length} dynamic tool(s) for this session (available starting next turn):`,
      ...results.map(
        (tool) => `- ${tool.fullToolName} (${tool.serverName}): ${tool.description}`
      )
    ].join("\n");

    return {
      rawOutputText,
      preview: truncatePreview(rawOutputText),
      mimeType: "text/plain",
      llmContent: {
        query: input.query,
        activated_tools: results.map((tool) => ({
          name: tool.fullToolName,
          server: tool.serverName,
          description: tool.description
        }))
      }
    };
  }
});
