import fs from "node:fs";
import { buildTool } from "../buildTool.ts";
import { coerceRequiredString } from "../common.ts";

type SkillLoadToolInput = {
  skill_id: string;
};

export const SkillLoadTool = buildTool({
  name: "SkillLoad",
  description: "读取指定 skill 的完整 SKILL.md 内容，并返回该 skill 目录绝对路径。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      skill_id: {
        type: "string",
        description: "要加载的 skill id。"
      }
    },
    required: ["skill_id"]
  },
  maxResultSizeChars: 20_000,
  isReadOnly: true,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input): SkillLoadToolInput {
    return {
      skill_id: coerceRequiredString(input.skill_id, "skill_id")
    };
  },
  getInputSummary(input) {
    return input.skill_id;
  },
  getStepTitle(input) {
    return `Load skill ${input.skill_id}`;
  },
  async execute(input, context) {
    if (!context.loadSkill || !context.sessionId || !context.workspaceId) {
      throw new Error("Skill loading is not available in this runtime.");
    }

    const content = context.loadSkill(context.workspaceRoot, {
      skillId: input.skill_id,
      mode: "full"
    });
    if (!content) {
      throw new Error(`Skill not found: ${input.skill_id}`);
    }
    const skillDir = content.skillDir;
    // loadSkill(mode: "full") already populated rawContent from the skill
    // catalog cache; reuse it instead of re-reading SKILL.md from disk. Fall
    // back to a direct read only if the cache somehow lacked the raw content.
    const skillMarkdown = content.rawContent ?? fs.readFileSync(content.entryPath, "utf8");

    context.activateSkill?.({
      rootPath: context.workspaceRoot,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId,
      skillId: input.skill_id,
      triggerMode: "manual",
      selectionReasons: ["Loaded explicitly via SkillLoad."]
    });
    context.recordSkillLoad?.({
      rootPath: context.workspaceRoot,
      sessionId: context.sessionId,
      skillId: input.skill_id,
      loadLevel: "full",
      loadedSections: content.sections.map((section) => section.section)
    });

    const resourcePaths = (content.resources ?? []).map((resource) => resource.relativePath);
    const rawOutputText = [
      `# ${input.skill_id}`,
      `skill_dir: ${skillDir}`,
      `skill_md_path: ${content.entryPath}`,
      resourcePaths.length > 0 ? `resources: ${resourcePaths.join(", ")}` : null,
      "## SKILL.md",
      skillMarkdown
    ]
      .filter(Boolean)
      .join("\n\n");

    return {
      rawOutputText,
      preview: rawOutputText.slice(0, 50_000),
      mimeType: "text/markdown",
      artifactKind: "report" as const,
      llmContent: {
        skill_id: input.skill_id,
        skill_dir: skillDir,
        skill_md_path: content.entryPath,
        resources: resourcePaths,
        skill_md_content: skillMarkdown
      }
    };
  }
});
