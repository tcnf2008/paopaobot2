import { buildTool } from "../buildTool.ts";
import { coerceOptionalString, coerceRequiredString } from "../common.ts";

type SkillLoadToolInput = {
  skill_id: string;
  mode: "metadata" | "overview" | "full" | "resource";
  resource_path?: string;
};

export const SkillLoadTool = buildTool({
  name: "SkillLoad",
  description: "按需加载一个 skill 的 overview、full 内容或指定资源文件。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      skill_id: {
        type: "string",
        description: "要加载的 skill id。"
      },
      mode: {
        type: "string",
        enum: ["metadata", "overview", "full", "resource"],
        description: "加载级别。"
      },
      resource_path: {
        type: "string",
        description: "当 mode=resource 时，要读取的 skill 内相对路径。"
      }
    },
    required: ["skill_id", "mode"]
  },
  maxResultSizeChars: 20_000,
  isReadOnly: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input): SkillLoadToolInput {
    const mode = coerceRequiredString(input.mode, "mode");
    if (mode !== "metadata" && mode !== "overview" && mode !== "full" && mode !== "resource") {
      throw new Error("mode must be metadata, overview, full, or resource.");
    }

    return {
      skill_id: coerceRequiredString(input.skill_id, "skill_id"),
      mode,
      resource_path: coerceOptionalString(input.resource_path, "resource_path")
    };
  },
  getInputSummary(input) {
    return `${input.mode}: ${input.skill_id}`;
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
      mode: input.mode,
      resourcePath: input.resource_path
    });
    if (!content) {
      throw new Error(`Skill not found: ${input.skill_id}`);
    }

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
      loadLevel: input.mode,
      loadedSections: content.sections.map((section) => section.section),
      loadedResourcePaths: content.resources.map((resource) => resource.relativePath)
    });

    const rawOutputText = [
      `# ${input.skill_id}`,
      `mode: ${input.mode}`,
      content.sections.length > 0 ? content.sections.map((section) => `## ${section.title}\n${section.content}`).join("\n\n") : null,
      content.resources.length > 0
        ? ["## Resources", ...content.resources.map((resource) => `- ${resource.relativePath} (${resource.kind})`)].join("\n")
        : null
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
        mode: input.mode,
        sections: content.sections,
        resources: content.resources
      }
    };
  }
});
