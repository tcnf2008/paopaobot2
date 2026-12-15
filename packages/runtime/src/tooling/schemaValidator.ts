export type JsonSchemaProperty = {
  type?: string | string[];
  enum?: readonly unknown[];
  minimum?: number;
  description?: string;
};

export type ToolJsonSchema = {
  type?: string;
  additionalProperties?: boolean;
  required?: readonly string[];
  properties?: Record<string, JsonSchemaProperty>;
};

function matchesSchemaType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * 在进入工具 normalizeInput / execute 之前对模型传入参数做基础 JSON Schema 校验，
 * 返回清晰可读的纠错提示，避免底层 TypeError 泄漏给模型。
 */
export function validateInputAgainstSchema(
  toolName: string,
  input: unknown,
  schema: ToolJsonSchema
): void {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error(`Invalid input for tool "${toolName}": expected a JSON object.`);
  }

  const record = input as Record<string, unknown>;
  const properties = schema.properties ?? {};
  const allowedKeys = Object.keys(properties);

  if (Array.isArray(schema.required)) {
    const missing = schema.required.filter(
      (key) => record[key] === undefined || record[key] === null
    );
    if (missing.length > 0) {
      throw new Error(
        `Invalid arguments for tool "${toolName}": missing required field(s): ${missing.join(", ")}.`
      );
    }
  }

  if (schema.additionalProperties === false && allowedKeys.length > 0) {
    const unknownKeys = Object.keys(record).filter((key) => !(key in properties));
    if (unknownKeys.length > 0) {
      throw new Error(
        `Invalid arguments for tool "${toolName}": unknown field(s): ${unknownKeys.join(", ")}. Allowed fields: ${allowedKeys.join(", ")}.`
      );
    }
  }

  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) {
      continue;
    }
    const propSchema = properties[key];
    if (!propSchema) {
      continue;
    }

    if (propSchema.type !== undefined) {
      const expectedTypes = Array.isArray(propSchema.type)
        ? propSchema.type
        : [propSchema.type];
      if (!expectedTypes.some((t) => matchesSchemaType(value, t))) {
        throw new Error(
          `Invalid argument "${key}" for tool "${toolName}": expected ${expectedTypes.join(" | ")}, got ${Array.isArray(value) ? "array" : typeof value}.`
        );
      }
    }

    if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(value)) {
      throw new Error(
        `Invalid argument "${key}" for tool "${toolName}": expected one of [${propSchema.enum.map((v) => JSON.stringify(v)).join(", ")}], got ${JSON.stringify(value)}.`
      );
    }

    if (
      typeof propSchema.minimum === "number" &&
      typeof value === "number" &&
      value < propSchema.minimum
    ) {
      throw new Error(
        `Invalid argument "${key}" for tool "${toolName}": expected >= ${propSchema.minimum}, got ${value}.`
      );
    }
  }
}
