import { buildTool } from "../buildTool.ts";
import { coerceOptionalBoolean, coerceOptionalString } from "../common.ts";

type SkillListInput = {
  query?: string;
  scope?: "builtin" | "user" | "workspace";
  tag?: string;
  enabled_only?: boolean;
};

export const SkillListTool = buildTool({
  name: "SkillList",
  description: "列出当前 workspace 可见的 skills，包含 builtin、user 和 workspace 级 skill。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: {
        type: "string",
        description: "可选搜索词。"
      },
      scope: {
        type: "string",
        enum: ["builtin", "user", "workspace"],
        description: "只查看某个 scope 的 skill。"
      },
      tag: {
        type: "string",
        description: "按 tag 过滤。"
      },
      enabled_only: {
        type: "boolean",
        description: "是否只返回 enabled 的 skill。"
      }
    }
  },
  maxResultSizeChars: 16_000,
  isReadOnly: true,
  parseCommand() {
    return null;
  },
  normalizeInput(input): SkillListInput {
    const scope = coerceOptionalString(input.scope, "scope");
    if (scope && scope !== "builtin" && scope !== "user" && scope !== "workspace") {
      throw new Error("scope must be builtin, user, or workspace.");
    }

    return {
      query: coerceOptionalString(input.query, "query"),
      scope: scope as SkillListInput["scope"] | undefined,
      tag: coerceOptionalString(input.tag, "tag"),
      enabled_only: coerceOptionalBoolean(input.enabled_only, "enabled_only")
    };
  },
  getInputSummary(input) {
    return input.query ?? input.scope ?? "list skills";
  },
  getStepTitle() {
    return "List skills";
  },
  async execute(input, context) {
    if (!context.listSkills) {
      throw new Error("Skill catalog is not available in this runtime.");
    }

    const skills = context.listSkills(context.workspaceRoot, {
      query: input.query,
      scopes: input.scope ? [input.scope] : undefined,
      tags: input.tag ? [input.tag] : undefined,
      enabledOnly: input.enabled_only
    });
    const rawOutputText = skills.length === 0
      ? "No matching skills found."
      : skills
          .map((skill) => [
            `# ${skill.title}`,
            `skill_id: ${skill.id}`,
            `scope: ${skill.scope}`,
            `status: ${skill.status}`,
            `description: ${skill.description}`,
            skill.tags.length > 0 ? `tags: ${skill.tags.join(", ")}` : null,
            skill.lastUsedAt ? `last_used_at: ${skill.lastUsedAt}` : null,
            `quality_score: ${skill.qualityScore.toFixed(2)}`
          ].filter(Boolean).join("\n"))
          .join("\n\n---\n\n");

    return {
      rawOutputText,
      preview: rawOutputText.slice(0, 2_000),
      mimeType: "text/markdown",
      artifactKind: "report" as const,
      llmContent: {
        skills: skills.map((skill) => ({
          id: skill.id,
          name: skill.name,
          title: skill.title,
          description: skill.description,
          scope: skill.scope,
          status: skill.status,
          tags: skill.tags,
          quality_score: skill.qualityScore
        }))
      }
    };
  }
});
