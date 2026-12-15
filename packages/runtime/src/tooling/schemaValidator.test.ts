import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateInputAgainstSchema } from "./schemaValidator.ts";

describe("validateInputAgainstSchema", () => {
  const sampleSchema = {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: { type: "string" },
      timeout: { type: "integer", minimum: 1 },
      cwd_mode: { type: "string", enum: ["workspace_root", "session_scratch"] }
    }
  };

  it("accepts valid input", () => {
    assert.doesNotThrow(() => {
      validateInputAgainstSchema(
        "Bash",
        { command: "echo ok", timeout: 5000, cwd_mode: "workspace_root" },
        sampleSchema
      );
    });
  });

  it("rejects missing required fields", () => {
    assert.throws(
      () => validateInputAgainstSchema("Bash", { timeout: 5000 }, sampleSchema),
      /missing required field\(s\): command/
    );
  });

  it("rejects unknown fields when additionalProperties is false", () => {
    assert.throws(
      () =>
        validateInputAgainstSchema(
          "Bash",
          { command: "echo ok", action: "execute" },
          sampleSchema
        ),
      /unknown field\(s\): action/
    );
  });

  it("rejects invalid type and enum values", () => {
    assert.throws(
      () => validateInputAgainstSchema("Bash", { command: 123 }, sampleSchema),
      /expected string, got number/
    );
    assert.throws(
      () =>
        validateInputAgainstSchema(
          "Bash",
          { command: "echo ok", cwd_mode: "invalid_mode" },
          sampleSchema
        ),
      /expected one of \["workspace_root", "session_scratch"\]/
    );
  });
});
