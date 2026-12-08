import type {
  SkillSelectionCandidateSnapshot,
  SkillSnapshot
} from "@paopao/shared";
import type {
  SkillSelectionContext,
  SkillSelectionResult,
  SkillSelectorOptions
} from "./types.ts";

const segmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh", { granularity: "word" })
    : null;

function tokenize(value: string): string[] {
  const normalized = value.toLowerCase();
  const tokens = new Set<string>();

  // 1. ASCII 标识符（至少 2 字符）
  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) {
    tokens.add(match[0]);
  }

  // 2. 中文/CJK 词元（优先 Intl.Segmenter，补充 2-gram 提升召回率）
  if (segmenter) {
    for (const seg of segmenter.segment(normalized)) {
      if (!seg.isWordLike) {
        continue;
      }
      const word = seg.segment.trim();
      if (/[\u4e00-\u9fff]/.test(word)) {
        if (word.length >= 2) {
          tokens.add(word);
        }
      } else if (word.length >= 2) {
        tokens.add(word);
      }
    }
  }

  for (const match of normalized.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0];
    tokens.add(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
  }

  return [...tokens];
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

export class SkillSelector {
  private readonly defaultMaxCandidates: number;

  private readonly explicitMentionBoost: number;

  private readonly recentUseBoost: number;

  constructor(options: SkillSelectorOptions = {}) {
    this.defaultMaxCandidates = options.defaultMaxCandidates ?? 10;
    this.explicitMentionBoost = options.explicitMentionBoost ?? 8;
    this.recentUseBoost = options.recentUseBoost ?? 2;
  }

  selectCandidates(
    context: SkillSelectionContext,
    skills: SkillSnapshot[]
  ): SkillSelectionResult {
    const querySource = [context.latestUserPrompt, context.activeTaskText ?? ""].filter(Boolean).join(" ");
    const prompt = querySource.toLowerCase();
    const promptTokens = unique(tokenize(querySource));
    const candidates: Array<{ candidate: SkillSelectionCandidateSnapshot; hasContentRelevance: boolean }> = skills
      .map((skill) => {
        let score = 0;
        const reasons: string[] = [];
        const explicitMention = prompt.includes(skill.name.toLowerCase());
        const alreadyActive = context.activeSkillIds.includes(skill.id);
        const recentlyUsed = Boolean(skill.lastUsedAt);
        const preferredAgentMatched =
          skill.compatibility.preferredAgents.length > 0 &&
          Boolean(context.agentType) &&
          skill.compatibility.preferredAgents.includes(context.agentType!);
        const filePatternMatched = context.matchedFilePatternSkillIds.includes(skill.id);

        if (explicitMention) {
          score += this.explicitMentionBoost;
          reasons.push(`Prompt explicitly mentions skill ${skill.name}.`);
        }

        const matchingTags = skill.tags.filter((tag) => {
          const lowerTag = tag.toLowerCase();
          return promptTokens.includes(lowerTag) || (lowerTag.length >= 2 && prompt.includes(lowerTag));
        });
        if (matchingTags.length > 0) {
          score += matchingTags.length * 2;
          reasons.push(`Prompt matches tags: ${matchingTags.join(", ")}.`);
        }

        const matchingDescriptionTokens = tokenize(skill.description).filter((token) =>
          promptTokens.includes(token)
        );
        if (matchingDescriptionTokens.length > 0) {
          score += Math.min(matchingDescriptionTokens.length, 4);
          reasons.push(`Prompt overlaps description tokens: ${matchingDescriptionTokens.join(", ")}.`);
        }

        const useWhenTokens = tokenize(skill.useWhen.join(" "));
        const matchingUseWhenTokens = useWhenTokens.filter((token) => promptTokens.includes(token));
        if (matchingUseWhenTokens.length > 0) {
          score += Math.min(matchingUseWhenTokens.length, 3);
          reasons.push(`Prompt matches use_when: ${matchingUseWhenTokens.slice(0, 3).join(", ")}.`);
        }

        const avoidWhenTokens = tokenize(skill.avoidWhen.join(" "));
        const matchingAvoidWhenTokens = avoidWhenTokens.filter((token) => promptTokens.includes(token));
        if (matchingAvoidWhenTokens.length >= 2) {
          score -= 4;
          reasons.push(`Prompt hits avoid_when guard (${matchingAvoidWhenTokens.slice(0, 3).join(", ")}).`);
        }

        const hasContentRelevance =
          explicitMention ||
          filePatternMatched ||
          matchingTags.length > 0 ||
          matchingDescriptionTokens.length > 0 ||
          matchingUseWhenTokens.length > 0;

        if (alreadyActive) {
          score += this.recentUseBoost;
          reasons.push("Skill is already active in the current session.");
        }

        if (recentlyUsed) {
          score += this.recentUseBoost;
          reasons.push("Skill was used recently in this workspace.");
        }

        if (preferredAgentMatched && context.agentType) {
          score += 2;
          reasons.push(`Skill prefers agent type ${context.agentType}.`);
        }

        if (filePatternMatched) {
          score += 2;
          reasons.push("Skill matches one or more active file paths.");
        }

        return {
          hasContentRelevance,
          candidate: {
            skillId: skill.id,
            score,
            reasons,
            suggestedLoadLevel: explicitMention || filePatternMatched ? "full" : score >= 6 && hasContentRelevance ? "overview" : "metadata",
            signals: {
              explicitMention,
              filePatternMatched,
              alreadyActive,
              recentlyUsed,
              preferredAgentMatched
            }
          } satisfies SkillSelectionCandidateSnapshot
        };
      })
      .filter((entry) => entry.candidate.score > 0)
      .sort(
        (left, right) =>
          right.candidate.score - left.candidate.score ||
          left.candidate.skillId.localeCompare(right.candidate.skillId)
      )
      .slice(0, context.maxCandidates || this.defaultMaxCandidates);

    return {
      candidates: candidates.map((entry) => entry.candidate),
      autoActivatedSkillIds: candidates
        .filter((entry) => entry.hasContentRelevance && entry.candidate.score >= 6)
        .slice(0, 2)
        .map((entry) => entry.candidate.skillId)
    };
  }
}
