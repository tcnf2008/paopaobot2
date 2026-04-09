import type {
  SkillSelectionCandidateSnapshot,
  SkillSnapshot
} from "@paopao/shared";
import type {
  SkillSelectionContext,
  SkillSelectionResult,
  SkillSelectorOptions
} from "./types.ts";

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9._-]+/i)
    .filter((token) => token.length >= 3);
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

export class SkillSelector {
  private readonly defaultMaxCandidates: number;

  private readonly explicitMentionBoost: number;

  private readonly recentUseBoost: number;

  private readonly qualityScoreWeight: number;

  constructor(options: SkillSelectorOptions = {}) {
    this.defaultMaxCandidates = options.defaultMaxCandidates ?? 5;
    this.explicitMentionBoost = options.explicitMentionBoost ?? 8;
    this.recentUseBoost = options.recentUseBoost ?? 2;
    this.qualityScoreWeight = options.qualityScoreWeight ?? 2;
  }

  selectCandidates(
    context: SkillSelectionContext,
    skills: SkillSnapshot[]
  ): SkillSelectionResult {
    const prompt = context.latestUserPrompt.toLowerCase();
    const promptTokens = unique(tokenize(context.latestUserPrompt));
    const candidates: SkillSelectionCandidateSnapshot[] = skills
      .map((skill) => {
        let score = 0;
        const reasons: string[] = [];

        if (prompt.includes(skill.name.toLowerCase())) {
          score += this.explicitMentionBoost;
          reasons.push(`Prompt explicitly mentions skill ${skill.name}.`);
        }

        const matchingTags = skill.tags.filter((tag) => promptTokens.includes(tag.toLowerCase()));
        if (matchingTags.length > 0) {
          score += matchingTags.length;
          reasons.push(`Prompt matches tags: ${matchingTags.join(", ")}.`);
        }

        const matchingDescriptionTokens = tokenize(skill.description).filter((token) =>
          promptTokens.includes(token)
        );
        if (matchingDescriptionTokens.length > 0) {
          score += Math.min(matchingDescriptionTokens.length, 4);
          reasons.push(`Prompt overlaps description tokens: ${matchingDescriptionTokens.join(", ")}.`);
        }

        if (context.activeSkillIds.includes(skill.id)) {
          score += this.recentUseBoost;
          reasons.push("Skill is already active in the current session.");
        }

        if (skill.lastUsedAt) {
          score += this.recentUseBoost;
          reasons.push("Skill was used recently in this workspace.");
        }

        if (skill.qualityScore !== 0) {
          score += skill.qualityScore * this.qualityScoreWeight;
          reasons.push(`Skill quality score contributes ${skill.qualityScore.toFixed(2)}.`);
        }

        if (skill.compatibility.preferredAgents.length > 0 && context.agentType) {
          if (skill.compatibility.preferredAgents.includes(context.agentType)) {
            score += 2;
            reasons.push(`Skill prefers agent type ${context.agentType}.`);
          }
        }

        const filePatternMatched = skill.compatibility.filePatterns.some((pattern) =>
          context.activeFilePaths.some((path) => path.endsWith(pattern.replace(/^\*\*\//, "")))
        );
        if (filePatternMatched) {
          score += 1;
          reasons.push("Skill matches one or more active file paths.");
        }

        return {
          skillId: skill.id,
          score,
          reasons,
          suggestedLoadLevel: score >= 6 ? "overview" : "metadata"
        } satisfies SkillSelectionCandidateSnapshot;
      })
      .filter((candidate) => candidate.score > 0)
      .sort((left, right) => right.score - left.score || left.skillId.localeCompare(right.skillId))
      .slice(0, context.maxCandidates || this.defaultMaxCandidates);

    return {
      candidates,
      autoActivatedSkillIds: candidates
        .filter((candidate) => candidate.score >= 6)
        .slice(0, 2)
        .map((candidate) => candidate.skillId)
    };
  }
}
