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
  hiddenFromModel?: boolean;
  parseCommand: RuntimeTool<Name, Input>["parseCommand"];
  normalizeInput?: RuntimeTool<Name, Input>["normalizeInput"];
  validateInput?: RuntimeTool<Name, Input>["validateInput"];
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
    isReadOnly: definition.isReadOnly ?? false,
    isDestructive: definition.isDestructive ?? false,
    isConcurrencySafe: definition.isConcurrencySafe ?? false,
    normalizeInput: definition.normalizeInput ?? ((input) => input as Input),
    ...definition
  };
}
