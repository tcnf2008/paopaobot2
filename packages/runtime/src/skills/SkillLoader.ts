import type {
  SkillContentSnapshot,
  SkillDocumentSectionSnapshot,
  SkillLoadInput
} from "@paopao/shared";
import { isSkillOverviewLoadLevel, type SkillLoaderOptions } from "./types.ts";

function takeSections(
  sections: SkillDocumentSectionSnapshot[],
  limit: number
): SkillDocumentSectionSnapshot[] {
  return sections.slice(0, Math.max(limit, 0));
}

export class SkillLoader {
  private readonly maxOverviewSections: number;

  private readonly maxFullSections: number;

  private readonly contentBySkillId = new Map<string, SkillContentSnapshot>();

  constructor(options: SkillLoaderOptions = {}) {
    this.maxOverviewSections = options.maxOverviewSections ?? 4;
    this.maxFullSections = options.maxFullSections ?? 12;
  }

  registerContent(content: SkillContentSnapshot): void {
    this.contentBySkillId.set(content.skillId, content);
  }

  load(input: SkillLoadInput): SkillContentSnapshot | null {
    const content = this.contentBySkillId.get(input.skillId);
    if (!content) {
      return null;
    }

    if (input.mode === "resource") {
      const filteredResources = input.resourcePath
        ? content.resources.filter((resource) => resource.relativePath === input.resourcePath)
        : content.resources;

      return {
        ...content,
        loadLevel: "resource",
        sections: [],
        resources: filteredResources,
        rawContent: null
      };
    }

    if (!isSkillOverviewLoadLevel(input.mode)) {
      return null;
    }

    const sections =
      input.mode === "metadata"
        ? []
        : input.mode === "overview"
          ? takeSections(content.sections, this.maxOverviewSections)
          : takeSections(content.sections, this.maxFullSections);

    return {
      ...content,
      loadLevel: input.mode,
      sections,
      rawContent: input.mode === "full" ? content.rawContent : null
    };
  }
}
