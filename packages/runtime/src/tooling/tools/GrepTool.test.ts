import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GrepTool } from "./GrepTool.ts";

const mockAppSettings = {
  accessPermission: "workspace_only" as const,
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

function createWorkspaceFixture(): {
  workspaceRoot: string;
  filePath: string;
  cleanup: () => void;
} {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "grep-tool-"));
  const filePath = path.join(workspaceRoot, "src", "sample.ts");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    [
      "export const serviceName = 'TanJingAddFanService';",
      "export const logicName = 'TanJingV2';",
      ""
    ].join("\n"),
    "utf8"
  );

  return {
    workspaceRoot,
    filePath,
    cleanup: () => fs.rmSync(workspaceRoot, { recursive: true, force: true })
  };
}

test("GrepTool parseCommand accepts a file path in --path", () => {
  const fixture = createWorkspaceFixture();

  try {
    const parsed = GrepTool.parseCommand(
      `TanJing --path ${fixture.filePath} -n`,
      {
        workspaceRoot: fixture.workspaceRoot,
        accessPermission: "workspace_only"
      }
    );

    assert.equal(parsed?.path, fixture.filePath);
    assert.equal(parsed?.pattern, "TanJing");
    assert.equal(parsed?.["-n"], true);
  } finally {
    fixture.cleanup();
  }
});

test("GrepTool executes against a single file target", async () => {
  const fixture = createWorkspaceFixture();

  try {
    const input = GrepTool.normalizeInput(
      {
        pattern: "TanJing",
        path: fixture.filePath,
        output_mode: "content",
        "-n": true
      },
      {
        workspaceRoot: fixture.workspaceRoot,
        accessPermission: "workspace_only"
      }
    );

    const output = await GrepTool.execute(input, {
      workspaceRoot: fixture.workspaceRoot,
      accessPermission: "workspace_only",
      appSettings: mockAppSettings
    });

    assert.match(output.rawOutputText, /sample\.ts:1:export const serviceName = 'TanJingAddFanService';/);
    assert.match(output.rawOutputText, /sample\.ts:2:export const logicName = 'TanJingV2';/);
    assert.deepEqual(output.llmContent.filenames, [fixture.filePath]);
  } finally {
    fixture.cleanup();
  }
});
