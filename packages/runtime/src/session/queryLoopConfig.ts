const DEFAULT_MAX_ITERATIONS = 24;

export type QueryLoopSettings = {
  maxIterations: number;
  maxIterationsSource: "override" | "env" | "default";
  rawMaxIterations: string | null;
};

export type QueryLoopSettingsOverrides = {
  maxIterations?: number;
};

function parsePositiveInt(value: string | undefined): number | null {
  if (!value) {
    return null;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function readQueryLoopSettings(
  overrides: QueryLoopSettingsOverrides = {}
): QueryLoopSettings {
  if (typeof overrides.maxIterations === "number" && Number.isFinite(overrides.maxIterations) && overrides.maxIterations > 0) {
    return {
      maxIterations: Math.floor(overrides.maxIterations),
      maxIterationsSource: "override",
      rawMaxIterations: String(overrides.maxIterations)
    };
  }

  const rawMaxIterations = process.env.PAOPAO_MAX_TOOL_ITERATIONS ?? null;
  const envMaxIterations = parsePositiveInt(rawMaxIterations ?? undefined);
  if (envMaxIterations !== null) {
    return {
      maxIterations: envMaxIterations,
      maxIterationsSource: "env",
      rawMaxIterations
    };
  }

  return {
    maxIterations: DEFAULT_MAX_ITERATIONS,
    maxIterationsSource: "default",
    rawMaxIterations
  };
}
