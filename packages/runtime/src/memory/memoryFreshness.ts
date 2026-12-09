import type { MemoryTopic, MemoryType } from "./types.ts";

const MS_PER_DAY = 86_400_000;

export type MemoryFreshnessPolicy = {
  /** 超过该天数后标记为 stale，提醒模型核实后再使用 */
  staleAfterDays: number;
  /** 达到衰减下限的参考天数 */
  decayHorizonDays: number;
  /** 自动召回打分时的最低衰减系数（防止高相关记忆被彻底清零） */
  minDecayWeight: number;
  /** 语义分类标签 */
  canonicalType: "user" | "feedback" | "lesson" | "project" | "reference";
};

const FRESHNESS_POLICIES: Record<MemoryType, MemoryFreshnessPolicy> = {
  user: {
    staleAfterDays: 90,
    decayHorizonDays: 365,
    minDecayWeight: 0.85,
    canonicalType: "user"
  },
  feedback: {
    staleAfterDays: 60,
    decayHorizonDays: 240,
    minDecayWeight: 0.75,
    canonicalType: "feedback"
  },
  reference: {
    staleAfterDays: 45,
    decayHorizonDays: 180,
    minDecayWeight: 0.70,
    canonicalType: "reference"
  },
  lesson: {
    staleAfterDays: 30,
    decayHorizonDays: 90,
    minDecayWeight: 0.55,
    canonicalType: "lesson"
  },
  project: {
    staleAfterDays: 14,
    decayHorizonDays: 60,
    minDecayWeight: 0.50,
    canonicalType: "project"
  },
  // 向后兼容历史类型映射
  strategy: {
    staleAfterDays: 30,
    decayHorizonDays: 90,
    minDecayWeight: 0.55,
    canonicalType: "lesson"
  },
  fact: {
    staleAfterDays: 14,
    decayHorizonDays: 60,
    minDecayWeight: 0.50,
    canonicalType: "project"
  }
};

export type MemoryFreshnessAssessment = {
  referenceTimestamp: string | null;
  ageDays: number | null;
  ageLabel: string | null;
  staleAfterDays: number;
  isStale: boolean;
  isExpired: boolean;
  expiresAt: string | null;
  decayFactor: number;
  warningText: string;
};

export function getMemoryFreshnessPolicy(type: MemoryType): MemoryFreshnessPolicy {
  return FRESHNESS_POLICIES[type] ?? FRESHNESS_POLICIES.project;
}

/**
 * 计算 ISO 时间戳距离 nowMs 经过的整天数（向下取整，未来时间钳制为 0）。
 */
export function computeMemoryAgeDays(isoTimestamp: string | null | undefined, nowMs = Date.now()): number | null {
  if (!isoTimestamp) {
    return null;
  }
  const parsedMs = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsedMs)) {
    return null;
  }
  return Math.max(0, Math.floor((nowMs - parsedMs) / MS_PER_DAY));
}

/**
 * 人类可读的相对年龄文案。
 * LLM 不擅长 ISO 日期减法，"47 days ago" 比 "2026-10-23" 更能触发模型对陈旧信息的警惕。
 */
export function formatMemoryAgeLabel(ageDays: number | null): string | null {
  if (ageDays === null) {
    return null;
  }
  if (ageDays === 0) {
    return "today";
  }
  if (ageDays === 1) {
    return "yesterday";
  }
  return `${ageDays} days ago`;
}

/**
 * 规范化可选的 expiresAt 字段：接受 YYYY-MM-DD 或完整 ISO 字符串。
 */
export function normalizeExpiresAt(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const dateOnlyMatch = /^(\d{4}-\d{2}-\d{2})$/.exec(trimmed);
  if (dateOnlyMatch) {
    const parsed = Date.parse(`${dateOnlyMatch[1]}T23:59:59.999Z`);
    if (Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === dateOnlyMatch[1]) {
      return dateOnlyMatch[1];
    }
    return null;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return new Date(parsed).toISOString();
}

/**
 * 判断一条带 expiresAt 的记忆是否已过有效期。
 * 对纯日期 YYYY-MM-DD，视为当天 UTC 23:59:59.999 之后过期。
 */
export function isMemoryExpired(expiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) {
    return false;
  }
  const trimmed = expiresAt.trim();
  if (!trimmed) {
    return false;
  }
  const targetMs = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? Date.parse(`${trimmed}T23:59:59.999Z`)
    : Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) {
    return false;
  }
  return nowMs > targetMs;
}

/**
 * 评估单条记忆的鲜度、衰减系数与面向模型的警示语。
 */
export function evaluateMemoryFreshness(
  topic: Pick<MemoryTopic, "type" | "updatedAt" | "lastVerifiedAt" | "createdAt" | "expiresAt">,
  nowMs = Date.now()
): MemoryFreshnessAssessment {
  const policy = getMemoryFreshnessPolicy(topic.type);
  const referenceTimestamp = topic.lastVerifiedAt ?? topic.updatedAt ?? topic.createdAt ?? null;
  const ageDays = computeMemoryAgeDays(referenceTimestamp, nowMs);
  const ageLabel = formatMemoryAgeLabel(ageDays);
  const expiresAt = normalizeExpiresAt(topic.expiresAt);
  const expired = isMemoryExpired(expiresAt, nowMs);

  if (expired) {
    return {
      referenceTimestamp,
      ageDays,
      ageLabel,
      staleAfterDays: policy.staleAfterDays,
      isStale: true,
      isExpired: true,
      expiresAt,
      decayFactor: 0,
      warningText:
        `This memory expired on ${expiresAt}. Do not rely on it unless re-confirmed; remove it with MemoryDelete or update it with MemoryWrite.`
    };
  }

  const isStale = ageDays !== null && ageDays >= policy.staleAfterDays;

  let decayFactor = 1;
  if (ageDays !== null && ageDays > policy.staleAfterDays) {
    const span = Math.max(1, policy.decayHorizonDays - policy.staleAfterDays);
    const progress = Math.min(1, (ageDays - policy.staleAfterDays) / span);
    decayFactor = Number((1 - progress * (1 - policy.minDecayWeight)).toFixed(4));
  }

  let warningText = "";
  if (isStale && ageDays !== null) {
    if (policy.canonicalType === "user") {
      warningText =
        `This user preference memory was last verified ${ageDays} days ago. Keep respecting it unless the user indicates a new preference.`;
    } else if (policy.canonicalType === "lesson") {
      warningText =
        `This lesson memory was last verified ${ageDays} days ago (stale threshold: ${policy.staleAfterDays}d). ` +
        `Code, dependencies, or environment may have evolved — verify before relying on it; refresh via MemoryWrite if still valid, or update/delete via MemoryDelete if outdated.`;
    } else {
      warningText =
        `This ${policy.canonicalType} memory was last verified ${ageDays} days ago (stale threshold: ${policy.staleAfterDays}d). ` +
        `Memories are point-in-time observations, not live state — verify against current repository/environment before relying on it, and update or delete if outdated.`;
    }
  }

  return {
    referenceTimestamp,
    ageDays,
    ageLabel,
    staleAfterDays: policy.staleAfterDays,
    isStale,
    isExpired: false,
    expiresAt,
    decayFactor,
    warningText
  };
}
