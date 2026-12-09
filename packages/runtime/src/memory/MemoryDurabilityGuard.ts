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
  /(?:\b(?:current|currently|today|tomorrow|yesterday|latest|real-time|live|as of)\b|当前|今天|今日|昨天|明天|实时|最新|截至)/i;

const EPHEMERAL_EXTERNAL_SIGNAL_PATTERN =
  /(?:\b(?:weather|temperature|(?:current|local)\s+time|timezone|clock|vix|stock|quote|price|exchange rate|aqi|air quality|headline|breaking news|score)\b|天气|温度|几点|(?:当前|本地|北京)时间|时区|VIX|指数|股价|汇率|空气质量|AQI|新闻|比分)/i;

/**
 * 匹配具体瞬时外部状态的快照特征（日期、时分、价格/点位/涨跌幅、温度、相对时间或即时天气词）。
 * 用于区分 `reference` 类型里的静态接口/文档说明与真正夹带实时数值快照的写入。
 */
const EPHEMERAL_SNAPSHOT_VALUE_PATTERN =
  /(?:\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\b\d{1,2}:\d{2}\b|[+-]?\d+(?:\.\d+)?%|[¥$€£]\s*\d+(?:\.\d+)?|\b\d{2,}\.\d+\b|-?\d+(?:\.\d+)?\s*(?:°[CF]|℃)|\b\d+\s*(?:minutes?|hours?)\s+ago\b|\d+\s*(?:分钟|小时)前|\b(?:sunny|rainy|cloudy|snowy|overcast)\b|多云|小雨|大雨|中雨|暴雨|阵雨|雾霾|晴转|阴转)/i;

const TRANSIENT_TASK_PATTERN =
  /(?:\b(?:next step|remaining work|blocked on|waiting for|current task|progress update|temporary workaround|one-off command|latest error|command output|exit code|stderr|stdout)\b|下一步|剩余工作|阻塞|等待中|当前任务|进展更新|临时方案|一次性命令|最新报错|命令输出|退出码)/i;

// 针对 lesson 经验教训类型：仍严格拦截瞬时任务进展和粘贴大段终端输出，但允许在复盘中提及排查过的报错模式或退出码背景
const LESSON_TRANSIENT_TASK_PATTERN =
  /(?:\b(?:next step|remaining work|blocked on|waiting for|current task|progress update|temporary workaround|one-off command|latest error)\b|下一步|剩余工作|阻塞|等待中|当前任务|进展更新|临时方案|一次性命令|最新报错)/i;

const RAW_COMMAND_OUTPUT_DUMP_PATTERN =
  /(?:^|\n)(?:stdout|stderr)\s*:\s*\n/i;

const PROJECT_LOCALITY_PATTERN =
  /(?:\b(?:this|current|the)\s+(?:repo|repository|workspace|codebase|project)\b|当前(?:仓库|项目|工作区)|这个(?:仓库|项目|工作区)|本(?:仓库|项目|工作区))/i;

function buildBody(input: MemoryDurabilityInput): string {
  return [
    input.title,
    input.description,
    input.content
  ].filter(Boolean).join("\n");
}

function extractTemporalCheckSegments(input: MemoryDurabilityInput): string[] {
  const segments: string[] = [];
  const header = [input.title, input.description].filter(Boolean).join(" ").trim();
  if (header) {
    segments.push(header);
  }
  for (const line of buildBody(input).split(/\r?\n/)) {
    for (const sentence of line.split(/[。！？；;!?]+/)) {
      const trimmed = sentence.trim();
      if (trimmed) {
        segments.push(trimmed);
      }
    }
  }
  return segments;
}

function containsTimeSensitiveExternalState(input: MemoryDurabilityInput): boolean {
  const segments = extractTemporalCheckSegments(input);
  for (const segment of segments) {
    if (!TEMPORAL_MARKER_PATTERN.test(segment) || !EPHEMERAL_EXTERNAL_SIGNAL_PATTERN.test(segment)) {
      continue;
    }
    if (input.type === "reference") {
      if (EPHEMERAL_SNAPSHOT_VALUE_PATTERN.test(segment)) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

export function validateMemoryDurability(
  input: MemoryDurabilityInput
): { ok: true } | { ok: false; reason: string } {
  const text = buildBody(input);
  if (MEMORY_SECRET_PATTERN.test(text)) {
    return { ok: false, reason: "contains secret-like material" };
  }

  if (containsTimeSensitiveExternalState(input)) {
    return { ok: false, reason: "contains time-sensitive external state" };
  }

  if (input.type === "lesson") {
    if (LESSON_TRANSIENT_TASK_PATTERN.test(text) || RAW_COMMAND_OUTPUT_DUMP_PATTERN.test(text)) {
      return { ok: false, reason: "contains transient task state or command output" };
    }
  } else if (TRANSIENT_TASK_PATTERN.test(text)) {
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
