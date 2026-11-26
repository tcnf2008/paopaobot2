import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SkillLoadTool } from "./SkillLoadTool.ts";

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

function createSkillFixture(): {
  workspaceRoot: string;
  skillId: string;
  skillDir: string;
  skillPath: string;
  cleanup: () => void;
} {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "skill-load-tool-"));
  const skillDir = path.join(workspaceRoot, ".paopao", "skills", "demo-skill");
  const skillPath = path.join(skillDir, "SKILL.md");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    skillPath,
    [
      "---",
      "name: demo-skill",
      "description: Demo skill",
      "---",
      "",
      "## Workflow",
      "1. Follow the evidence.",
      ""
    ].join("\n"),
    "utf8"
  );

  return {
    workspaceRoot,
    skillId: "skill:user:demo-skill",
    skillDir,
    skillPath,
    cleanup: () => fs.rmSync(workspaceRoot, { recursive: true, force: true })
  };
}

test("SkillLoadTool normalizeInput only requires skill_id", () => {
  const input = SkillLoadTool.normalizeInput(
    {
      skill_id: "skill:user:demo-skill",
      mode: "overview",
      resource_path: "templates/example.md"
    },
    {
      workspaceRoot: "/tmp/workspace",
      accessPermission: "workspace_only"
    }
  );

  assert.deepEqual(input, {
    skill_id: "skill:user:demo-skill"
  });
});

test("SkillLoadTool returns the full SKILL.md content and absolute skill directory", async () => {
  const fixture = createSkillFixture();
  const seenCalls: Array<{ type: string; payload: Record<string, unknown> }> = [];

  try {
    const input = SkillLoadTool.normalizeInput(
      {
        skill_id: fixture.skillId
      },
      {
        workspaceRoot: fixture.workspaceRoot,
        accessPermission: "workspace_only"
      }
    );

    const output = await SkillLoadTool.execute(input, {
      workspaceRoot: fixture.workspaceRoot,
      accessPermission: "workspace_only",
      appSettings: mockAppSettings,
      workspaceId: "ws_demo",
      sessionId: "session_demo",
      loadSkill: (workspaceRoot, loadInput) => {
        seenCalls.push({
          type: "load",
          payload: {
            workspaceRoot,
            skillId: loadInput.skillId,
            mode: loadInput.mode
          }
        });
        return {
          skillId: fixture.skillId,
          loadLevel: "full",
          skillDir: fixture.skillDir,
          entryPath: fixture.skillPath,
          sections: [
            {
              section: "workflow",
              title: "Workflow",
              content: "1. Follow the evidence.",
              truncated: false
            }
          ],
          resources: [],
          rawContent: "## Workflow\n1. Follow the evidence."
        };
      },
      activateSkill: (payload) => {
        seenCalls.push({
          type: "activate",
          payload
        });
        return {
          skillId: fixture.skillId,
          workspaceId: "ws_demo",
          sessionId: "session_demo",
          triggerMode: "manual",
          loadLevel: "metadata",
          selectionReasons: [],
          loadedSections: [],
          loadedResourcePaths: [],
          activatedAt: "2026-04-20T00:00:00.000Z",
          lastLoadedAt: "2026-04-20T00:00:00.000Z"
        };
      },
      recordSkillLoad: (payload) => {
        seenCalls.push({
          type: "record",
          payload
        });
        return null;
      }
    });

    assert.ok(output.rawOutputText.includes(`skill_dir: ${fixture.skillDir}`));
    assert.match(output.rawOutputText, /## SKILL\.md/);
    assert.match(output.rawOutputText, /name: demo-skill/);
    assert.equal(output.llmContent.skill_dir, fixture.skillDir);
    assert.equal(output.llmContent.skill_md_path, fixture.skillPath);
    assert.match(String(output.llmContent.skill_md_content), /## Workflow/);
    assert.deepEqual(seenCalls, [
      {
        type: "load",
        payload: {
          workspaceRoot: fixture.workspaceRoot,
          skillId: fixture.skillId,
          mode: "full"
        }
      },
      {
        type: "activate",
        payload: {
          rootPath: fixture.workspaceRoot,
          workspaceId: "ws_demo",
          sessionId: "session_demo",
          skillId: fixture.skillId,
          triggerMode: "manual",
          selectionReasons: ["Loaded explicitly via SkillLoad."]
        }
      },
      {
        type: "record",
        payload: {
          rootPath: fixture.workspaceRoot,
          sessionId: "session_demo",
          skillId: fixture.skillId,
          loadLevel: "full",
          loadedSections: ["workflow"]
        }
      }
    ]);
  } finally {
    fixture.cleanup();
  }
});
