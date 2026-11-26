import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { BashTool } from "./BashTool.ts";
import type { ToolExecutionContext } from "../types.ts";

const repoRoot = process.cwd();

const mockAppSettings = {
  accessPermission: "full_disk_access" as const,
  models: [],
  defaultModelId: null,
  lastUsedModelId: null,
  lastUsedThinkingEffort: null,
  llmBaseUrl: "",
  llmApiKey: "",
  llmModel: "",
  llmContextWindowTokens: 128_000,
  llmMaxOutputTokens: 8_192,
  maxToolIterations: 1_000,
  isTaskPanelCollapsed: false
};

function createMockContext(): ToolExecutionContext {
  return {
    workspaceRoot: repoRoot,
    allowedRoots: [repoRoot],
    accessPermission: "full_disk_access",
    appSettings: mockAppSettings
  };
}

describe("BashTool", () => {
  it("executes standard command with zero exit code", async () => {
    const context = createMockContext();
    const result = await BashTool.execute({ command: 'echo "paopao-test-output"' }, context);

    assert.ok(result.rawOutputText.includes("paopao-test-output"));
    assert.strictEqual(result.llmContent.exit_code, 0);
    assert.strictEqual(result.llmContent.is_error, false);
  });

  it("handles grep returning exit code 1 gracefully without throwing", async () => {
    const context = createMockContext();
    // Grep for non-existent pattern in existing package.json returns exit code 1
    const result = await BashTool.execute(
      { command: 'grep "nonexistentpattern99999" package.json' },
      context
    );

    assert.strictEqual(result.llmContent.exit_code, 1);
    assert.strictEqual(result.llmContent.is_error, false);
    assert.ok(result.rawOutputText.includes("Exit code 1 (No matches found)"));
  });

  it("handles non-zero exit code without throwing and preserves stderr/stdout", async () => {
    const context = createMockContext();
    const result = await BashTool.execute(
      { command: "node -e 'console.log(\"out-log\"); console.error(\"err-log\"); process.exit(42)'" },
      context
    );

    assert.strictEqual(result.llmContent.exit_code, 42);
    assert.strictEqual(result.llmContent.is_error, true);
    assert.ok(result.rawOutputText.includes("out-log"));
    assert.ok(result.rawOutputText.includes("err-log"));
    assert.ok(result.rawOutputText.includes("Exit code 42"));
  });

  it("handles process killed by signal (e.g. SIGTERM/SIGKILL) without throwing and sets 128+signal", async () => {
    const context = createMockContext();
    const result = await BashTool.execute(
      { command: "node -e 'process.kill(process.pid, \"SIGTERM\")'" },
      context
    );

    assert.strictEqual(result.llmContent.is_error, true);
    assert.strictEqual(result.llmContent.exit_code, 128 + 15);
    assert.ok(result.rawOutputText.includes("Exit code 143"));
  });

  it("avoids repeating 'Command failed with exit code X' in semantic output", async () => {
    const context = createMockContext();
    const result = await BashTool.execute(
      { command: "node -e 'process.exit(1)'" },
      context
    );

    assert.strictEqual(result.rawOutputText.trim(), "Exit code 1");
  });

  it("throws on timeout", async () => {
    const context = createMockContext();
    await assert.rejects(
      async () => {
        await BashTool.execute(
          { command: "node -e 'setTimeout(() => {}, 2000)'", timeout: 100 },
          context
        );
      },
      /Command timed out after 100ms/
    );
  });
});
