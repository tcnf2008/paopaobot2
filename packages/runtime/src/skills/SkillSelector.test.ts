import test from "node:test";
import assert from "node:assert/strict";
import type { SkillSnapshot } from "@paopao/shared";
import { SkillSelector } from "./SkillSelector.ts";

function createSkill(input: Partial<SkillSnapshot> & Pick<SkillSnapshot, "id" | "name" | "title" | "description">): SkillSnapshot {
  return {
    schemaVersion: 1,
    version: null,
    scope: "user",
    status: "enabled",
    rootDir: "D:/skills",
    entryPath: "D:/skills/SKILL.md",
    tags: [],
    compatibility: {
      preferredAgents: [],
      recommendedTools: [],
      requiredTools: [],
      filePatterns: []
    },
    useWhen: [],
    avoidWhen: [],
    quickStart: [],
    overviewSectionsAvailable: [],
    resourceIndex: [],
    shadowedBySkillId: null,
    updatedAt: null,
    lastIndexedAt: null,
    lastUsedAt: null,
    helpfulCount: 0,
    unhelpfulCount: 0,
    qualityScore: 0,
    conditional: false,
    ...input
  };
}

test("SkillSelector emits explicit and file-pattern signals and suggests full load when warranted", () => {
  const selector = new SkillSelector();
  const explicitSkill = createSkill({
    id: "skill:user:doc-writer",
    name: "doc-writer",
    title: "Doc Writer",
    description: "Draft markdown documentation.",
    compatibility: {
      preferredAgents: ["primary"],
      recommendedTools: [],
      requiredTools: [],
      filePatterns: ["docs/**/*.md"]
    },
    conditional: true
  });
  const backgroundSkill = createSkill({
    id: "skill:user:cleanup",
    name: "cleanup",
    title: "Cleanup",
    description: "General cleanup."
  });

  const result = selector.selectCandidates(
    {
      workspaceId: "ws_1",
      workspaceRoot: "D:/repo",
      sessionId: "session_1",
      agentType: "primary",
      latestUserPrompt: "Use doc-writer to update the guide",
      activeTaskText: null,
      activeFilePaths: ["D:/repo/docs/guide.md"],
      matchedFilePatternSkillIds: ["skill:user:doc-writer"],
      activeSkillIds: [],
      maxCandidates: 5
    },
    [explicitSkill, backgroundSkill]
  );

  assert.equal(result.candidates.length, 1);
  assert.deepEqual(result.autoActivatedSkillIds, ["skill:user:doc-writer"]);
  assert.equal(result.candidates[0]?.skillId, "skill:user:doc-writer");
  assert.equal(result.candidates[0]?.suggestedLoadLevel, "full");
  assert.deepEqual(result.candidates[0]?.signals, {
    explicitMention: true,
    filePatternMatched: true,
    alreadyActive: false,
    recentlyUsed: false,
    preferredAgentMatched: true
  });
});
