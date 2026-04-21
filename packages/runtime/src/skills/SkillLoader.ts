import type { SkillContentSnapshot, SkillContentLoadRequest } from "@paopao/shared";
import { type SkillCatalogService } from "./SkillCatalogService.ts";
import type { SkillLoaderOptions } from "./types.ts";

function takeSections(
  sections: SkillContentSnapshot["sections"],
  limit: number
): SkillContentSnapshot["sections"] {
  return sections.slice(0, Math.max(limit, 0));
}

export class SkillLoader {
  private readonly maxOverviewSections: number;

  private readonly maxFullSections: number;

  constructor(
    private readonly catalogService: SkillCatalogService,
    options: SkillLoaderOptions = {}
  ) {
    this.maxOverviewSections = options.maxOverviewSections ?? 4;
    this.maxFullSections = options.maxFullSections ?? 12;
  }

  load(workspaceRoot: string | null, input: SkillContentLoadRequest): SkillContentSnapshot | null {
    const content = this.catalogService.load(workspaceRoot, input);
    if (!content) {
      return null;
    }

    if (input.mode === "overview") {
      return {
        ...content,
        sections: takeSections(content.sections, this.maxOverviewSections),
        rawContent: null
      };
    }

    if (input.mode === "full") {
      return {
        ...content,
        sections: takeSections(content.sections, this.maxFullSections)
      };
    }

    return content;
  }
}
