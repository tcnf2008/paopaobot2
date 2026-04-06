import test from "node:test";
import assert from "node:assert/strict";
import { readQueryLoopSettings } from "./queryLoopConfig.ts";

function withEnv<T>(key: string, value: string | undefined, run: () => T): T {
  const previous = process.env[key];

  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }

  try {
    return run();
  } finally {
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
}

test("readQueryLoopSettings uses the default max iterations when unset", () => {
  const settings = withEnv("PAOPAO_MAX_TOOL_ITERATIONS", undefined, () => readQueryLoopSettings());

  assert.equal(settings.maxIterations, 24);
  assert.equal(settings.maxIterationsSource, "default");
  assert.equal(settings.rawMaxIterations, null);
});

test("readQueryLoopSettings uses the env max iterations when provided", () => {
  const settings = withEnv("PAOPAO_MAX_TOOL_ITERATIONS", "64", () => readQueryLoopSettings());

  assert.equal(settings.maxIterations, 64);
  assert.equal(settings.maxIterationsSource, "env");
  assert.equal(settings.rawMaxIterations, "64");
});

test("readQueryLoopSettings prefers explicit overrides", () => {
  const settings = withEnv("PAOPAO_MAX_TOOL_ITERATIONS", "64", () =>
    readQueryLoopSettings({ maxIterations: 128 })
  );

  assert.equal(settings.maxIterations, 128);
  assert.equal(settings.maxIterationsSource, "override");
  assert.equal(settings.rawMaxIterations, "128");
});
