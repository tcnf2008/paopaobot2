import assert from "node:assert/strict";
import test from "node:test";
import {
  computeMemoryAgeDays,
  evaluateMemoryFreshness,
  formatMemoryAgeLabel,
  isMemoryExpired,
  normalizeExpiresAt
} from "./memoryFreshness.ts";

const NOW_ISO = "2026-12-09T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

test("computeMemoryAgeDays and formatMemoryAgeLabel handle today, yesterday, older, and future timestamps", () => {
  assert.equal(computeMemoryAgeDays("2026-12-09T02:00:00.000Z", NOW_MS), 0);
  assert.equal(formatMemoryAgeLabel(0), "today");

  assert.equal(computeMemoryAgeDays("2026-12-08T10:00:00.000Z", NOW_MS), 1);
  assert.equal(formatMemoryAgeLabel(1), "yesterday");

  assert.equal(computeMemoryAgeDays("2026-10-20T12:00:00.000Z", NOW_MS), 50);
  assert.equal(formatMemoryAgeLabel(50), "50 days ago");

  // 未来时间戳钳制为 0
  assert.equal(computeMemoryAgeDays("2026-12-12T00:00:00.000Z", NOW_MS), 0);
  assert.equal(computeMemoryAgeDays(null, NOW_MS), null);
});

test("evaluateMemoryFreshness applies type-specific stale thresholds and decay factors", () => {
  const freshLesson = evaluateMemoryFreshness(
    {
      type: "lesson",
      createdAt: "2026-12-08T12:00:00.000Z",
      updatedAt: "2026-12-08T12:00:00.000Z",
      lastVerifiedAt: "2026-12-08T12:00:00.000Z",
      expiresAt: null
    },
    NOW_MS
  );
  assert.equal(freshLesson.isStale, false);
  assert.equal(freshLesson.decayFactor, 1);
  assert.equal(freshLesson.warningText, "");

  // 45 天前的 lesson 超过 30 天阈值，触发 stale 警告和衰减
  const staleLesson = evaluateMemoryFreshness(
    {
      type: "lesson",
      createdAt: "2026-10-25T12:00:00.000Z",
      updatedAt: "2026-10-25T12:00:00.000Z",
      lastVerifiedAt: "2026-10-25T12:00:00.000Z",
      expiresAt: null
    },
    NOW_MS
  );
  assert.equal(staleLesson.isStale, true);
  assert.equal(staleLesson.ageLabel, "45 days ago");
  assert.ok(staleLesson.decayFactor < 1 && staleLesson.decayFactor >= 0.55);
  assert.match(staleLesson.warningText, /45 days ago/);
  assert.match(staleLesson.warningText, /MemoryDelete/);

  // 同一时间点的 user 偏好（阈值 90 天）仍为新鲜
  const userPref = evaluateMemoryFreshness(
    {
      type: "user",
      createdAt: "2026-10-25T12:00:00.000Z",
      updatedAt: "2026-10-25T12:00:00.000Z",
      lastVerifiedAt: "2026-10-25T12:00:00.000Z",
      expiresAt: null
    },
    NOW_MS
  );
  assert.equal(userPref.isStale, false);
  assert.equal(userPref.decayFactor, 1);
  assert.equal(userPref.warningText, "");

  // 很久前创建但昨天刚重新验证的 lesson 应当是新鲜的
  const reVerifiedLesson = evaluateMemoryFreshness(
    {
      type: "lesson",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastVerifiedAt: "2026-12-08T12:00:00.000Z",
      expiresAt: null
    },
    NOW_MS
  );
  assert.equal(reVerifiedLesson.isStale, false);
  assert.equal(reVerifiedLesson.ageLabel, "yesterday");
  assert.equal(reVerifiedLesson.decayFactor, 1);
});

test("evaluateMemoryFreshness and isMemoryExpired handle expiresAt accurately", () => {
  assert.equal(normalizeExpiresAt("2026-12-01"), "2026-12-01");
  assert.equal(normalizeExpiresAt("2026-02-31"), null);
  assert.equal(isMemoryExpired("2026-12-01", NOW_MS), true);
  assert.equal(isMemoryExpired("2026-12-09", NOW_MS), false);
  assert.equal(isMemoryExpired("2026-12-15", NOW_MS), false);

  const expiredProject = evaluateMemoryFreshness(
    {
      type: "project",
      createdAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:00.000Z",
      lastVerifiedAt: "2026-11-20T00:00:00.000Z",
      expiresAt: "2026-12-01"
    },
    NOW_MS
  );
  assert.equal(expiredProject.isExpired, true);
  assert.equal(expiredProject.decayFactor, 0);
  assert.match(expiredProject.warningText, /expired on 2026-12-01/i);
});
