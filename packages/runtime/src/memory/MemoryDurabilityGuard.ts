import type { MemoryLocation, MemoryType } from "./types.ts";

export type MemoryWriteSource = "tool" | "extract" | "consolidate" | "dream";

export type MemoryDurabilityInput = {
  location: MemoryLocation;
  type: MemoryType;
  title: string;
  description: string;
  content: string;
  source: MemoryWriteSource;
};

export const MEMORY_SECRET_PATTERN =
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|api[_-]?key\s*[:=]\s*['"]?[A-Za-z0-9_\-]{16,}|password\s*[:=]\s*['"]?\S{8,})/i;

const TEMPORAL_MARKER_PATTERN =
  /(?:\b(?:current|currently|today|tomorrow|yesterday|latest|real-time|live|as of)\b|当前|今天|昨天|明天|实时|最新|截至)/i;

const EPHEMERAL_EXTERNAL_SIGNAL_PATTERN =
  /(?:\b(?:weather|temperature|time(?:zone)?|clock|vix|stock|quote|price|exchange rate|aqi|air quality|headline|breaking news|score)\b|天气|温度|几点|时间|时区|VIX|指数|股价|汇率|空气质量|AQI|新闻|比分)/i;

const TRANSIENT_TASK_PATTERN =
  /(?:\b(?:next step|remaining work|blocked on|waiting for|current task|progress update|temporary workaround|one-off command|latest error|command output|exit code|stderr|stdout)\b|下一步|剩余工作|阻塞|等待中|当前任务|进展更新|临时方案|一次性命令|最新报错|命令输出|退出码)/i;

const PROJECT_LOCALITY_PATTERN =
  /(?:\b(?:this|current|the)\s+(?:repo|repository|workspace|codebase|project)\b|当前(?:仓库|项目|工作区)|这个(?:仓库|项目|工作区)|本(?:仓库|项目|工作区))/i;

function buildBody(input: MemoryDurabilityInput): string {
  return [
    input.title,
    input.description,
    input.content
  ].filter(Boolean).join("\n");
}

export function validateMemoryDurability(
  input: MemoryDurabilityInput
): { ok: true } | { ok: false; reason: string } {
  const text = buildBody(input);
  if (MEMORY_SECRET_PATTERN.test(text)) {
    return { ok: false, reason: "contains secret-like material" };
  }

  if (TEMPORAL_MARKER_PATTERN.test(text) && EPHEMERAL_EXTERNAL_SIGNAL_PATTERN.test(text)) {
    return { ok: false, reason: "contains time-sensitive external state" };
  }

  if (TRANSIENT_TASK_PATTERN.test(text)) {
    return { ok: false, reason: "contains transient task state or command output" };
  }

  if (input.location.scope === "global" && input.source === "extract") {
    return { ok: false, reason: "global memory does not allow automatic transcript extraction" };
  }

  if (input.location.scope === "global" && PROJECT_LOCALITY_PATTERN.test(text)) {
    return { ok: false, reason: "contains project-local context that does not belong in global memory" };
  }

  if (
    input.location.scope === "agent" &&
    input.type === "fact" &&
    input.source === "tool" &&
    PROJECT_LOCALITY_PATTERN.test(text)
  ) {
    return { ok: false, reason: "agent memory should not store project-local facts as stable facts" };
  }

  return { ok: true };
}

export function assertMemoryDurable(input: MemoryDurabilityInput): void {
  const result = validateMemoryDurability(input);
  if (!result.ok) {
    throw new Error(`Refusing to write non-durable memory: ${result.reason}`);
  }
}
