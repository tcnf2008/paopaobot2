import type { ToolName } from "@paopao/shared";
import type { RuntimeTool } from "./types.ts";

type ToolDefinition<Name extends ToolName, Input extends Record<string, unknown>> = {
  name: Name;
  aliases?: string[];
  description: string;
  inputSchema: RuntimeTool<Name, Input>["inputSchema"];
  maxResultSizeChars?: number;
  isReadOnly?: boolean;
  isDestructive?: boolean;
  isConcurrencySafe?: boolean;
  parseCommand: RuntimeTool<Name, Input>["parseCommand"];
  getInputSummary: RuntimeTool<Name, Input>["getInputSummary"];
  getStepTitle: RuntimeTool<Name, Input>["getStepTitle"];
  execute: RuntimeTool<Name, Input>["execute"];
};

export function buildTool<Name extends ToolName, Input extends Record<string, unknown>>(
  definition: ToolDefinition<Name, Input>
): RuntimeTool<Name, Input> {
  return {
    aliases: definition.aliases ?? [],
    maxResultSizeChars: definition.maxResultSizeChars ?? 20_000,
    isReadOnly: definition.isReadOnly ?? true,
    isDestructive: definition.isDestructive ?? false,
    isConcurrencySafe: definition.isConcurrencySafe ?? true,
    ...definition
  };
}
