import type { ToolName } from "@paopao/shared";
import { splitLeadingCommand } from "./common.ts";
import { BashTool } from "./tools/BashTool.ts";
import { BashOutputTool } from "./tools/BashOutputTool.ts";
import { KillShellTool } from "./tools/KillShellTool.ts";
import { validateInputAgainstSchema } from "./schemaValidator.ts";
import { EditTool } from "./tools/EditTool.ts";
import { GrepTool } from "./tools/GrepTool.ts";
import { GlobTool } from "./tools/GlobTool.ts";
import {
  MemoryConsolidateTool,
  MemoryDeleteTool,
  MemoryReadTool,
  MemorySearchTool,
  MemoryWriteTool
} from "./tools/MemoryTools.ts";
import { ReadTool } from "./tools/ReadTool.ts";
import { SubagentTool } from "./tools/SubagentTool.ts";
import { SkillListTool } from "./tools/SkillListTool.ts";
import { SkillLoadTool } from "./tools/SkillLoadTool.ts";
import { SkillRunTool } from "./tools/SkillRunTool.ts";
import { BrowserActionTool } from "./tools/BrowserActionTool.ts";
import { BrowserInspectTool } from "./tools/BrowserInspectTool.ts";
import { BrowserOpenTool } from "./tools/BrowserOpenTool.ts";
import { BrowserScreenshotTool } from "./tools/BrowserScreenshotTool.ts";
import { AttachFileTool } from "./tools/AttachFileTool.ts";
import { WebFetchTool } from "./tools/WebFetchTool.ts";
import { WebSearchTool } from "./tools/WebSearchTool.ts";
import { ToolSearchTool } from "./tools/ToolSearchTool.ts";
import { WriteTool } from "./tools/WriteTool.ts";
import type {
  ModelToolDefinition,
  RuntimeToolAny,
  ToolCallPlan,
  ToolExecutionContext,
  ToolExecutionOutput,
  ToolPathScope
} from "./types.ts";
export type { ToolCallPlan } from "./types.ts";

import { ContextReadTool, ContextSearchTool } from "./tools/ContextTools.ts";

import { UpdatePlanTool } from "./tools/UpdatePlanTool.ts";

const runtimeTools = [
  UpdatePlanTool,
  ContextReadTool,
  ContextSearchTool,
  ReadTool,
  GrepTool,
  GlobTool,
  WebFetchTool,
  MemorySearchTool,
  MemoryReadTool,
  MemoryWriteTool,
  MemoryDeleteTool,
  MemoryConsolidateTool,
  EditTool,
  WriteTool,
  BashTool,
  BashOutputTool,
  KillShellTool,
  WebSearchTool,
  SubagentTool,
  SkillListTool,
  SkillLoadTool,
  SkillRunTool,
  BrowserOpenTool,
  BrowserInspectTool,
  BrowserActionTool,
  BrowserScreenshotTool,
  AttachFileTool,
  ToolSearchTool
] satisfies RuntimeToolAny[];

const toolByName = new Map<ToolName, RuntimeToolAny>(
  runtimeTools.map((tool) => [tool.name, tool])
);

const dynamicToolByName = new Map<string, RuntimeToolAny>();

const toolByCommand = new Map<string, RuntimeToolAny>(
  runtimeTools.flatMap((tool) => [tool.name, ...tool.aliases].map((name) => [name.toLowerCase(), tool] as const))
);

export function registerDynamicTools(tools: readonly RuntimeToolAny[]): void {
  for (const tool of tools) {
    dynamicToolByName.set(tool.name, tool);
  }
}

export function unregisterDynamicTools(toolNames: readonly string[]): void {
  for (const toolName of toolNames) {
    dynamicToolByName.delete(toolName);
  }
}

export function clearDynamicTools(): void {
  dynamicToolByName.clear();
}

export function getRuntimeTools(): RuntimeToolAny[] {
  return [...runtimeTools, ...dynamicToolByName.values()];
}

export function getModelToolDefinitions(
  allowedToolNames?: ReadonlySet<ToolName>,
  activatedDynamicToolNames?: ReadonlySet<string>
): ModelToolDefinition[] {
  const builtin = runtimeTools
    .filter((tool) => !tool.hiddenFromModel && (!allowedToolNames || allowedToolNames.has(tool.name)))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema
    }));
  if (!activatedDynamicToolNames || activatedDynamicToolNames.size === 0) {
    return builtin;
  }
  const dynamic = [...activatedDynamicToolNames]
    .map((name) => dynamicToolByName.get(name))
    .filter((tool): tool is RuntimeToolAny => Boolean(tool))
    .filter((tool) => !allowedToolNames || allowedToolNames.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema
    }));
  return [...builtin, ...dynamic];
}

export function isDynamicTool(toolName: ToolName): boolean {
  return !toolByName.has(toolName) && dynamicToolByName.has(toolName);
}

export function getToolByName(toolName: ToolName): RuntimeToolAny {
  const tool = toolByName.get(toolName) ?? dynamicToolByName.get(toolName);
  if (!tool) {
    throw new Error(`Unsupported tool: ${toolName}`);
  }
  return tool;
}

export function isConcurrentReadOnlyTool(toolName: ToolName): boolean {
  const tool = toolByName.get(toolName) ?? dynamicToolByName.get(toolName);
  if (!tool) {
    return false;
  }
  return tool.isReadOnly && tool.isConcurrencySafe && !tool.isDestructive;
}

export function createToolPlanFromInput(
  toolName: ToolName,
  input: Record<string, unknown>,
  context: {
    workspaceRoot: string;
    accessPermission?: import("@paopao/shared").AppAccessPermission;
  } & ToolPathScope
): ToolCallPlan {
  const tool = getToolByName(toolName);
  validateInputAgainstSchema(tool.name, input, tool.inputSchema);
  const normalizedInput = tool.normalizeInput(input, {
    workspaceRoot: context.workspaceRoot,
    accessPermission: context.accessPermission ?? "workspace_only",
    allowedRoots: context.allowedRoots,
    sessionDataDir: context.sessionDataDir,
    sessionOutputDir: context.sessionOutputDir,
    sessionScratchDir: context.sessionScratchDir
  });

  return {
    toolName: tool.name,
    input: normalizedInput,
    inputJson: JSON.stringify(normalizedInput),
    inputSummary: tool.getInputSummary(normalizedInput),
    stepTitle: tool.getStepTitle(normalizedInput)
  };
}

export function getToolInputSummary(toolName: ToolName, input: unknown): string {
  const tool = toolByName.get(toolName) ?? dynamicToolByName.get(toolName);
  if (!tool) {
    return toolName;
  }
  return tool.getInputSummary(input as Record<string, unknown>);
}

export function shouldPersistToolResult(toolName: ToolName, outputText: string): boolean {
  const tool = getToolByName(toolName);
  return Number.isFinite(tool.maxResultSizeChars) && outputText.length > tool.maxResultSizeChars;
}

export function planToolPrompt(
  prompt: string,
  context: {
    workspaceRoot: string;
    accessPermission?: import("@paopao/shared").AppAccessPermission;
  } & ToolPathScope
): ToolCallPlan | null {
  const command = splitLeadingCommand(prompt);
  if (!command) {
    return null;
  }

  const tool = toolByCommand.get(command.commandName.toLowerCase());
  if (!tool) {
    return null;
  }

  const input = tool.parseCommand(command.argsText, {
    workspaceRoot: context.workspaceRoot,
    accessPermission: context.accessPermission ?? "workspace_only",
    allowedRoots: context.allowedRoots,
    sessionDataDir: context.sessionDataDir,
    sessionOutputDir: context.sessionOutputDir,
    sessionScratchDir: context.sessionScratchDir
  });

  if (!input) {
    return null;
  }

  return createToolPlanFromInput(tool.name, input, context);
}

export async function executeToolPlan(
  plan: ToolCallPlan,
  context: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const tool = getToolByName(plan.toolName);
  return tool.execute(plan.input, context);
}
