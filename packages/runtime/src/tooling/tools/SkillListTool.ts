import { buildTool } from "../buildTool.ts";
import { coerceOptionalBoolean, coerceOptionalString } from "../common.ts";

type SkillListInput = {
  query?: string;
  scope?: "builtin" | "user";
  tag?: string;
  enabled_only?: boolean;
};

export const SkillListTool = buildTool({
  name: "SkillList",
  description:
    "List currently installed skills from the local catalog. Use this when the task may require a specialized workflow or integration and you should check existing skills before concluding the runtime cannot do it.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: {
        type: "string",
        description: "Optional search text for name, description, or tags."
      },
      scope: {
        type: "string",
        enum: ["builtin", "user"],
        description: "Optionally restrict results to builtin or user-installed skills."
      },
      tag: {
        type: "string",
        description: "Optional tag filter."
      },
      enabled_only: {
        type: "boolean",
        description: "When true, only return enabled skills."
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
    if (scope && scope !== "builtin" && scope !== "user") {
      throw new Error("scope must be builtin or user.");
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
            `skill_dir: ${skill.skillDir}`,
            `scope: ${skill.scope}`,
            `status: ${skill.status}`,
            `conditional: ${skill.conditional ? "yes" : "no"}`,
            `description: ${skill.description}`,
            skill.tags.length > 0 ? `tags: ${skill.tags.join(", ")}` : null,
            skill.lastUsedAt ? `last_used_at: ${skill.lastUsedAt}` : null,
            `rootPath: ${skill.rootDir}`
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
          conditional: skill.conditional,
          tags: skill.tags,
          skillDir: skill.skillDir,
          rootPath: skill.rootDir
        }))
      }
    };
  }
});
